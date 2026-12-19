const os = require('os');
const fs = require('fs');
const path = require('path');
const { evaluatePrinterReadiness } = require('./printerStatusMapping');
const { hasMatchingPrintCompletionEvent, buildPrintCompletionEventQueryCommand } = require('./printCompletionEvent');
const { execWindowsCommand } = require('./windowsCommandQueue');

function encodePowerShellValue(value) {
  return Buffer.from(String(value), 'utf16le').toString('base64');
}

function buildPrinterStatusCommand(printerName) {
  const encodedName = encodePowerShellValue(printerName);
  return `$ErrorActionPreference = 'Stop'; $printerName = [System.Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${encodedName}')); $escapedName = $printerName.Replace('\\', '\\\\').Replace("'", "''"); $filter = "Name = '$escapedName'"; $printer = Get-CimInstance -ClassName Win32_Printer -Filter $filter -ErrorAction Stop | Select-Object -First 1 PrinterStatus, ExtendedPrinterStatus, DetectedErrorState, ExtendedDetectedErrorState, WorkOffline, PortName; if ($null -ne $printer) { $printer | ConvertTo-Json -Compress }`;
}

function sanitizeDiagnosticText(value, maxLength = 400) {
  if (value === undefined || value === null) return undefined;
  return String(value)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\b(password|passwd|token|secret|api[_-]?key|authorization)\s*[:=]\s*[^\s,;]+/gi, '$1=[REDACTED]')
    .replace(/\b[A-Z]:\\[^\s"']+/gi, '[PATH]')
    .trim()
    .slice(0, maxLength);
}

function buildProcessErrorDiagnostics(error, stderr) {
  return {
    code: error && error.code,
    errno: error && error.errno,
    syscall: sanitizeDiagnosticText(error && error.syscall, 80),
    killed: error && error.killed,
    signal: error && error.signal,
    message: sanitizeDiagnosticText(error && error.message, 240),
    stderr: sanitizeDiagnosticText(stderr, 400)
  };
}

function buildPrintJobQueryCommand(printerName) {
  const encodedName = encodePowerShellValue(printerName);
  return `$printerName = [System.Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${encodedName}')); Get-PrintJob -PrinterName $printerName -ErrorAction SilentlyContinue | Select-Object Id, DocumentName, JobStatus, SubmittedTime, TotalPages, PagesPrinted, Size | ConvertTo-Json`;
}

function buildRemovePrintJobCommand(printerName, jobId) {
  const encodedName = encodePowerShellValue(printerName);
  const encodedJobId = encodePowerShellValue(jobId);
  return `$printerName = [System.Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${encodedName}')); $jobId = [System.Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${encodedJobId}')); Get-PrintJob -PrinterName $printerName | Where-Object { $_.DocumentName -like ('*' + $jobId + '*') } | Remove-PrintJob`;
}

/**
 * Classifies printer connection type based on port name.
 *
 * Rules:
 * - USB019 or USB-prefixed port (e.g. USB001, USB019, USB*, usb://...) -> 'USB'
 * - Verified TCP/IP or WSD network port (e.g. IP_*, 192.168.*, WSD-*, TCP_*, socket://...) -> 'Network'
 * - Unrecognized port / missing / empty -> 'Unknown'
 *
 * @param {string} portName
 * @returns {'USB' | 'Network' | 'Unknown'}
 */
function classifyConnection(portName) {
  if (!portName || typeof portName !== 'string') return 'Unknown';
  const port = portName.trim();
  if (!port) return 'Unknown';

  // 1. USB detection: USB019, USB001, USB*, usb://
  if (/^USB/i.test(port) || /^usb:\/\//i.test(port)) {
    return 'USB';
  }

  // 2. Network detection: Verified TCP/IP, IP, WSD, socket, ipp, http, https
  if (
    /^(IP_|TCP_|WSD[-_]|NET_)/i.test(port) ||
    /^(?:[0-9]{1,3}\.){3}[0-9]{1,3}(?::\d+)?$/.test(port) ||
    /:\d+$/.test(port) ||
    /^(socket|ipp|ipps|http|https|lpd):\/\//i.test(port) ||
    /\b(tcp|wsd|raw|lpr)\b/i.test(port)
  ) {
    return 'Network';
  }

  // 3. Unrecognized port
  return 'Unknown';
}

class SpoolerMonitor {
  constructor(options = {}) {
    const { execFile, printerName, journal } = options;
    this.execFile = execFile;
    this.printerName = printerName;
    this.printerDeviceId = options.printerDeviceId || null;
    this.platform = options.platform || os.platform();
    this.isWin = this.platform === 'win32';
    this.journal = journal;
    this.isCheckingStatus = false;
    this.disposed = false;
    this.statusCheckGeneration = 0;
    this.portName = 'Unknown';
    this.connectionType = 'Unknown';
  }

  dispose() {
    this.disposed = true;
    this.statusCheckGeneration += 1;
    this.isCheckingStatus = false;
  }

  reportStatusQueryError(socket, message = 'Windows printer inventory unavailable') {
    if (this.disposed) return;
    // An untrusted or failed inventory must never leave an old physical port reported as current.
    this.portName = 'Unknown';
    this.connectionType = 'Unknown';
    this.emitStatus(socket, true, message, 'Unknown');
  }

  checkPrinterStatusFromInventory(socket, printerRecord) {
    if (this.disposed || !this.printerName || this.printerName === 'SimulationMode') return;

    const reportedName = printerRecord && typeof printerRecord.windowsPrinterName === 'string'
      ? printerRecord.windowsPrinterName.trim()
      : '';
    if (!reportedName || reportedName.toLowerCase() !== this.printerName.trim().toLowerCase()) {
      this.reportStatusQueryError(socket, 'Printer Queue Missing or Renamed');
      return;
    }

    const rawPort = typeof printerRecord.portName === 'string' ? printerRecord.portName.trim() : '';
    if (!rawPort) {
      this.reportStatusQueryError(socket, 'Printer Port Binding Not Verified');
      return;
    }

    const connectionType = classifyConnection(rawPort);
    this.portName = rawPort;
    this.connectionType = connectionType;

    const readiness = evaluatePrinterReadiness(printerRecord);
    const isError = !readiness.canPrint;
    const errorMessage = readiness.message || (isError
      ? (readiness.reason || 'Printer Status Not Verified')
      : '');
    this.emitStatus(socket, isError, errorMessage, connectionType, readiness.isWarning);
  }

  checkPrinterStatus(socket) {
    if (this.disposed) return;
    if (!this.printerName || this.printerName === 'SimulationMode') return;
    if (this.isCheckingStatus) return; // Prevent overlapping executions
    this.isCheckingStatus = true;
    const generation = ++this.statusCheckGeneration;
    const isCurrent = () => !this.disposed && this.statusCheckGeneration === generation;
    
    if (this.isWin) {
      execWindowsCommand(this.execFile, 'powershell.exe', [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        buildPrinterStatusCommand(this.printerName)
      ], { timeout: 10000, maxBuffer: 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
        if (!isCurrent()) return;
        this.isCheckingStatus = false;
        if (error) {
          const diagnostics = buildProcessErrorDiagnostics(error, stderr);
          console.error(`Error querying printer status: ${JSON.stringify(diagnostics)}`);
          this.emitStatus(socket, true, `Query Error: ${error.message}`, 'Unknown');
          return;
        }

        const rawOutput = (stdout || '').trim();
        if (!rawOutput) {
          this.emitStatus(socket, true, 'Printer Queue Missing or Renamed', 'Unknown');
          return;
        }

        let statusRecord = null;
        try {
          const parsed = JSON.parse(rawOutput);
          statusRecord = Array.isArray(parsed) ? parsed[0] : parsed;
          if (!statusRecord || typeof statusRecord !== 'object') statusRecord = null;
        } catch (_) {
          // Backward-compatible parser for plain-text output
        }

        const readField = (name) => {
          if (statusRecord) {
            const key = Object.keys(statusRecord).find((k) => k.toLowerCase() === name.toLowerCase());
            if (key) return statusRecord[key];
          }
          const match = stdout.match(new RegExp('(?:' + name + ')\\s*[:=]\\s*([^\\r\\n,;]+)', 'i'));
          return match ? match[1].trim() : undefined;
        };

        const rawWorkOffline = readField('WorkOffline');
        let workOffline = null;
        if (rawWorkOffline !== undefined && rawWorkOffline !== null) {
          if (rawWorkOffline === true || String(rawWorkOffline).toLowerCase() === 'true') {
            workOffline = true;
          } else if (rawWorkOffline === false || String(rawWorkOffline).toLowerCase() === 'false') {
            workOffline = false;
          }
        } else if (/WorkOffline\s*:\s*True/i.test(stdout)) {
          workOffline = true;
        } else if (/WorkOffline\s*:\s*False/i.test(stdout)) {
          workOffline = false;
        }

        const rawPort = readField('PortName') || '';
        const connectionType = classifyConnection(rawPort);
        this.portName = rawPort || 'Unknown';
        this.connectionType = connectionType;

        const readiness = evaluatePrinterReadiness({
          workOffline,
          printerStatus: readField('PrinterStatus'),
          extendedPrinterStatus: readField('ExtendedPrinterStatus'),
          detectedErrorState: readField('DetectedErrorState'),
          extendedDetectedErrorState: readField('ExtendedDetectedErrorState')
        });

        let isError = !readiness.canPrint;
        let errorMessage = readiness.message || (isError ? (readiness.reason || 'Printer Status Not Verified') : '');

        if (!isError && (stdout.includes('Paper Out') || stdout.includes('Out of Paper'))) {
          isError = true;
          errorMessage = 'Out of Paper';
        } else if (!isError && stdout.includes('Jam')) {
          isError = true;
          errorMessage = 'Paper Jam';
        }

        this.emitStatus(socket, isError, errorMessage, connectionType, readiness.isWarning);
      });
    } else {
      // Linux CUPS
      this.execFile('lpstat', ['-v', this.printerName], { timeout: 8000 }, (vError, vStdout) => {
        if (!isCurrent()) return;
        let rawPort = '';
        if (!vError && vStdout) {
          const match = vStdout.match(/device for [^:]+:\s*([^\r\n]+)/i);
          if (match) rawPort = match[1].trim();
        }
        const connectionType = classifyConnection(rawPort);
        this.portName = rawPort || 'Unknown';
        this.connectionType = connectionType;

        this.execFile('lpstat', ['-p', this.printerName], { timeout: 8000 }, (error, stdout) => {
          if (!isCurrent()) return;
          this.isCheckingStatus = false;
          if (error) {
            this.emitStatus(socket, true, `Query Error: ${error.message}`, connectionType);
            return;
          }

          const rawOutput = (stdout || '').trim();
          if (!rawOutput) {
            this.emitStatus(socket, true, 'Printer Queue Missing or Renamed', connectionType);
            return;
          }

          let isError = false;
          let errorMessage = '';
          const output = (stdout || '').toLowerCase();

          if (output.includes('paused') || output.includes('disabled') || output.includes('offline') || output.includes('unplugged')) {
            isError = true;
            errorMessage = 'Printer Offline or Paused';
          } else if (output.includes('paper out') || output.includes('media empty')) {
            isError = true;
            errorMessage = 'Out of Paper';
          } else if (output.includes('jam')) {
            isError = true;
            errorMessage = 'Paper Jam';
          }

          this.emitStatus(socket, isError, errorMessage, connectionType);
        });
      });
    }
  }

  emitStatus(socket, isError, errorMessage, connectionType = this.connectionType || 'Unknown', isWarning = false) {
    if (this.disposed) return;
    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const memoryUsage = ((totalMem - freeMem) / totalMem * 100).toFixed(2);
    const uptime = os.uptime();
    // The backend accepts at most 128 characters for errorMessage. Bound and sanitize
    // Windows/PowerShell diagnostics before emitting device telemetry.
    const safeDiagnosticMessage = sanitizeDiagnosticText(errorMessage, 128) || '';
    const safeErrorMessage = isWarning && !isError ? '' : safeDiagnosticMessage;
    const safeWarningMessage = isWarning && !isError ? safeDiagnosticMessage : '';

    socket.emit('printer_status_update', {
      isError,
      isWarning: Boolean(isWarning) && !isError,
      warningMessage: safeWarningMessage,
      errorMessage: safeErrorMessage || '',
      printerName: this.printerName,
      ...(this.printerDeviceId ? { printerDeviceId: this.printerDeviceId } : {}),
      connectionType,
      telemetry: {
        memoryUsage: `${memoryUsage}%`,
        uptime: `${uptime}s`,
        platform: os.platform(),
        arch: os.arch(),
        connectionType,
        portName: this.portName !== 'Unknown' ? this.portName : undefined
      },
      timestamp: new Date().toISOString()
    });
  }

  startPollingJob(jobId, localFilePath, socket, printerBinding = {}, options = {}) {
    const eventBinding = printerBinding && printerBinding.printerDeviceId
      ? {
          printerDeviceId: printerBinding.printerDeviceId,
          windowsPrinterName: printerBinding.windowsPrinterName
        }
      : {};

    if (!this.printerName || this.printerName === 'SimulationMode') {
      console.log(`⚠️  SIMULATION MODE: Bypassing physical print for job ${jobId}`);
      socket.emit('print_spooler_success', { jobId, ...eventBinding });
      setTimeout(() => {
        if (this.journal) this.journal.recordCompleted(jobId, { mode: 'simulation', ...eventBinding });
        socket.emit('print_physical_success', { jobId, mode: 'simulation', ...eventBinding });
        if (fs.existsSync(localFilePath)) fs.unlinkSync(localFilePath);
      }, 3000);
      return null;
    }

    console.log(`👀 Monitoring spooler queue for Job ${jobId}...`);
    const dispatchStartedAt = options.dispatchStartedAt ? new Date(options.dispatchStartedAt) : new Date();
    const monitoringStartedAt = new Date();
    let checkAttempts = 0;
    let wasSeenInQueue = false;
    let spoolerJobId = null;
    let isPollingExecution = false;
    const maxAttempts = Number.isInteger(options.maxAttempts) && options.maxAttempts > 0 ? options.maxAttempts : 450; // 15 minutes at 2-second polling intervals
    
    const pollSpooler = setInterval(() => {
      // Guard against overlapping PowerShell processes
      if (isPollingExecution) return;
      
      checkAttempts++;
      if (checkAttempts > maxAttempts) {
        clearInterval(pollSpooler);
        console.error('Spooler monitoring timed out for Job ' + jobId + '.');
        const emitAmbiguous = (reason) => {
          socket.emit('print_physical_ambiguous', { jobId, reason, wasSeenInQueue, ...eventBinding });
          if (fs.existsSync(localFilePath)) fs.unlinkSync(localFilePath);
        };
        // Event 307 is accepted only when exact document basename and printer queue match.
        if (this.isWin) {
          const expectedDocumentName = path.basename(localFilePath);
          const eventQueryStart = new Date(monitoringStartedAt.getTime() - 5000);
          execWindowsCommand(this.execFile, 'powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', buildPrintCompletionEventQueryCommand(eventQueryStart)], { timeout: 10000, maxBuffer: 1024 * 1024, windowsHide: true }, (eventError, eventStdout) => {
            if (eventError) return emitAmbiguous('Spooler timeout; PrintService completion evidence unavailable');
            let events = [];
            try { const raw = (eventStdout || '').trim(); events = raw ? JSON.parse(raw) : []; }
            catch (_) { return emitAmbiguous('Spooler timeout; PrintService completion evidence malformed'); }
            if (!hasMatchingPrintCompletionEvent(events, this.printerName, expectedDocumentName, spoolerJobId)) return emitAmbiguous('Spooler timeout; no correlated PrintService completion evidence');
            if (this.journal) this.journal.recordCompleted(jobId, { completionEvidence: 'windows_printservice_event_307', documentName: expectedDocumentName, printerName: this.printerName, spoolerJobId, ...eventBinding });
            socket.emit('print_physical_success', { jobId, completionEvidence: 'windows_printservice_event_307', spoolerJobId, ...eventBinding });
            if (fs.existsSync(localFilePath)) fs.unlinkSync(localFilePath);
          });
        } else {
          emitAmbiguous(wasSeenInQueue ? 'Spooler Monitoring Timeout while in queue' : 'Job was never observed in queue within timeout window');
        }
        return;
      }

      if (this.isWin) {
        isPollingExecution = true;
        execWindowsCommand(this.execFile, 'powershell.exe', [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          buildPrintJobQueryCommand(this.printerName)
        ], { timeout: 6000 }, (error, stdout) => {
          isPollingExecution = false;
          if (error) {
            // Log warning but do not abort polling
            return; 
          }

          if (!stdout || stdout.trim() === '') {
            // Queue is currently empty!
            // CRITICAL SAFETY RULE: Never mark COMPLETED solely because the spooler queue is empty!
            if (wasSeenInQueue) {
              // Windows queue removal alone is not proof of printing. Require Event 307,
              // correlated by spooler JobId when available or exact document name otherwise.
              if (this.isWin) {
                isPollingExecution = true;
                const eventQueryStart = new Date(monitoringStartedAt.getTime() - 5000);
                execWindowsCommand(this.execFile, 'powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', buildPrintCompletionEventQueryCommand(eventQueryStart)], { timeout: 10000, maxBuffer: 1024 * 1024, windowsHide: true }, (eventError, eventStdout) => {
                  isPollingExecution = false;
                  if (eventError) return;
                  let events = [];
                  try { const raw = (eventStdout || '').trim(); events = raw ? JSON.parse(raw) : []; }
                  catch (_) { return; }
                  if (!hasMatchingPrintCompletionEvent(events, this.printerName, path.basename(localFilePath), spoolerJobId)) return;
                  clearInterval(pollSpooler);
                  if (this.journal) this.journal.recordCompleted(jobId, { wasSeenInQueue: true, spoolerJobId, completionEvidence: 'windows_printservice_event_307', ...eventBinding });
                  socket.emit('print_physical_success', { jobId, wasSeenInQueue: true, spoolerJobId, completionEvidence: 'windows_printservice_event_307', ...eventBinding });
                  if (fs.existsSync(localFilePath)) fs.unlinkSync(localFilePath);
                });
                return;
              }
              // Verified transition: It was in queue, and now is safely cleared
              clearInterval(pollSpooler);
              console.log(`✅ Job ${jobId} physically completed (verified in spooler and cleared)!`);
              if (this.journal) this.journal.recordCompleted(jobId, { wasSeenInQueue: true, ...eventBinding });
              socket.emit('print_physical_success', { jobId, wasSeenInQueue: true, ...eventBinding });
              if (fs.existsSync(localFilePath)) fs.unlinkSync(localFilePath);
            }
            // A job never observed in the queue has no positive completion evidence.
            // Keep polling; the bounded timeout below will report AMBIGUOUS, never SUCCESS.
            return;
          }

          try {
            let jobs = JSON.parse(stdout);
            if (!Array.isArray(jobs)) jobs = [jobs];

            const exactJob = jobs.find(j => j.DocumentName && j.DocumentName.includes(jobId));
            const dispatchTime = dispatchStartedAt.getTime() - 5000;
            const recentJobs = jobs.filter((j) => {
              const submittedAt = j && j.SubmittedTime ? new Date(j.SubmittedTime).getTime() : NaN;
              return Number.isFinite(submittedAt) && submittedAt >= dispatchTime;
            });
            // Drivers may rename the document to a generic label. Bind only when
            // exactly one queue item was submitted in this job dispatch window.
            const ourJob = exactJob || (recentJobs.length === 1 ? recentJobs[0] : null);
            
            if (ourJob) {
              wasSeenInQueue = true;
              if (ourJob.Id !== undefined && ourJob.Id !== null) spoolerJobId = String(ourJob.Id);
              const status = ourJob.JobStatus || '';
              if (status.includes('Error') || status.includes('PaperOut') || status.includes('PaperJam') || status.includes('Blocked')) {
                clearInterval(pollSpooler);
                console.error(`❌ Physical Print Error for Job ${jobId}: ${status}`);
                socket.emit('print_physical_error', { jobId, error: status, ...eventBinding });
                execWindowsCommand(this.execFile, 'powershell.exe', [
                  '-NoProfile',
                  '-NonInteractive',
                  '-Command',
                  buildRemovePrintJobCommand(this.printerName, jobId)
                ], { timeout: 5000 }, (removeError) => {
                  if (removeError) {
                    console.warn('[SPOOLER] Could not remove failed print job from queue: ' + removeError.code);
                  }
                }, { label: 'spooler-job-remove' });
                if (fs.existsSync(localFilePath)) fs.unlinkSync(localFilePath);
              }
            } else if (wasSeenInQueue) {
              // Was seen in queue on previous check, now gone -> completed!
              clearInterval(pollSpooler);
              console.log(`✅ Job ${jobId} physically completed (cleared from spooler)!`);
              if (this.journal) this.journal.recordCompleted(jobId, { wasSeenInQueue: true, ...eventBinding });
              socket.emit('print_physical_success', { jobId, wasSeenInQueue: true, ...eventBinding });
              if (fs.existsSync(localFilePath)) fs.unlinkSync(localFilePath);
            }
          } catch (e) {
            // JSON parse error, ignore and continue
          }
        });
      } else {
        // Linux CUPS
        isPollingExecution = true;
        this.execFile('lpstat', ['-o', this.printerName], { timeout: 5000 }, (error, stdout) => {
          isPollingExecution = false;
          if (error) return;
          const output = stdout || '';
          
          if (output.includes(jobId)) {
            wasSeenInQueue = true;
          } else if (wasSeenInQueue) {
             clearInterval(pollSpooler);
             console.log(`✅ Job ${jobId} physically completed (cleared from spooler)!`);
             if (this.journal) this.journal.recordCompleted(jobId, { wasSeenInQueue: true, ...eventBinding });
             socket.emit('print_physical_success', { jobId, wasSeenInQueue: true, ...eventBinding });
             if (fs.existsSync(localFilePath)) fs.unlinkSync(localFilePath);
          }
          // If CUPS never exposed this job, an empty queue is not completion proof.
          // Leave the bounded timeout to report AMBIGUOUS rather than guessing SUCCESS.
        });
      }
    }, 2000); // 2 second interval avoids CPU/process starvation

    return pollSpooler;
  }
}

SpoolerMonitor.classifyConnection = classifyConnection;
SpoolerMonitor.buildPrinterStatusCommand = buildPrinterStatusCommand;
SpoolerMonitor.buildPrintJobQueryCommand = buildPrintJobQueryCommand;
SpoolerMonitor.buildRemovePrintJobCommand = buildRemovePrintJobCommand;

module.exports = SpoolerMonitor;
