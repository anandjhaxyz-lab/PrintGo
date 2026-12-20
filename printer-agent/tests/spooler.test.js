const fs = require('fs');
const SpoolerMonitor = require('../src/spooler');
const { processReconcileActiveJobs } = require('../src/reconnectReconciliation');

jest.mock('fs');
jest.useFakeTimers();

describe('PowerShell command encoding', () => {
  test('encodes Windows queue names instead of interpolating them into script source', () => {
    const queueName = "Office Printer 'Primary'; Write-Error injected";
    const encoded = Buffer.from(queueName, 'utf16le').toString('base64');
    const script = SpoolerMonitor.buildPrinterStatusCommand(queueName);

    expect(script).toContain(`FromBase64String('${encoded}')`);
    expect(script).not.toContain(queueName);
    expect(script).toContain('$printerName');
    expect(script).toContain("$ErrorActionPreference = 'Stop'");
    expect(script).toContain("-ClassName Win32_Printer -Filter $filter -ErrorAction Stop");
    expect(script).toContain("$escapedName = $printerName.Replace('\\', '\\\\').Replace(\"'\", \"''\")");
    expect(script).toContain("$filter = \"Name = '$escapedName'\"");
    expect(script).toContain("Select-Object -First 1");
    expect(script).toContain("if ($null -ne $printer)");
  });

  test.each([
    ['EPSON L6460 Series', "Name = 'EPSON L6460 Series'"],
    ["John's Office Printer", "Name = 'John''s Office Printer'"],
    ['\\\\PrintServer\\HP LaserJet M1136', "Name = '\\\\\\\\PrintServer\\\\HP LaserJet M1136'"],
    ["\\\\PrintServer\\Bob's Canon USB001", "Name = '\\\\\\\\PrintServer\\\\Bob''s Canon USB001'"]
  ])('escapes WQL backslash and apostrophe characters safely for %s', (queueName, expectedFilter) => {
    const encoded = Buffer.from(queueName, 'utf16le').toString('base64');
    const script = SpoolerMonitor.buildPrinterStatusCommand(queueName);

    expect(script).toContain(`FromBase64String('${encoded}')`);
    expect(script).not.toContain(queueName);
    expect(script).toContain("$escapedName = $printerName.Replace('\\', '\\\\').Replace(\"'\", \"''\")");

    if (process.platform === 'win32') {
      const { execFileSync } = require('child_process');
      // Verify the exact runtime $filter value built by PowerShell without querying hardware.
      const prefix = script.split('$printer = Get-CimInstance')[0];
      const output = execFileSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', `${prefix} $filter`],
        { encoding: 'utf8' }
      ).trim();
      expect(output).toBe(expectedFilter);
    }
  });

  test('encodes both queue and job identifiers for spooler polling and removal', () => {
    const queueName = "Office Printer 'Primary'";
    const jobId = 'job-123';
    const queueEncoded = Buffer.from(queueName, 'utf16le').toString('base64');
    const jobEncoded = Buffer.from(jobId, 'utf16le').toString('base64');

    const query = SpoolerMonitor.buildPrintJobQueryCommand(queueName);
    const remove = SpoolerMonitor.buildRemovePrintJobCommand(queueName, jobId);

    expect(query).toContain(`FromBase64String('${queueEncoded}')`);
    expect(query).not.toContain(queueName);
    expect(remove).toContain(`FromBase64String('${queueEncoded}')`);
    expect(remove).toContain(`FromBase64String('${jobEncoded}')`);
    expect(remove).not.toContain(queueName);
    expect(remove).not.toContain(jobId);
  });
});

describe('SpoolerMonitor', () => {
  let mockExecFile;
  let mockSocket;
  let monitor;

  beforeEach(() => {
    mockExecFile = jest.fn();
    mockSocket = {
      emit: jest.fn()
    };

    monitor = new SpoolerMonitor({
      execFile: mockExecFile,
      printerName: 'TestPrinter',
      platform: 'win32'
    });

    fs.existsSync.mockReturnValue(true);
    fs.unlinkSync.mockClear();
  });

  function mockCim(overrides = {}) {
    return JSON.stringify({
      PrinterStatus: 3,
      ExtendedPrinterStatus: 2,
      DetectedErrorState: 0,
      ExtendedDetectedErrorState: 0,
      WorkOffline: false,
      PortName: 'USB001',
      ...overrides
    });
  }

  describe('checkPrinterStatus', () => {
    it('sanitizes and bounds diagnostic text before sending telemetry', () => {
      monitor.emitStatus(mockSocket, true, 'Query Error: bad\r\npassword=secret ' + 'x'.repeat(180), 'USB');
      const payload = mockSocket.emit.mock.calls[0][1];
      expect(payload.errorMessage).toContain('password=[REDACTED]');
      expect(payload.errorMessage.length).toBeLessThanOrEqual(128);
      expect(payload.errorMessage).not.toMatch(/[\u0000-\u001f\u007f]/);
      expect(payload.errorMessage).not.toContain('password=secret');
    });

    it('includes PrinterDeviceId only for a device-scoped monitor', () => {
      const deviceMonitor = new SpoolerMonitor({
        execFile: mockExecFile,
        printerName: 'Epson L6460',
        printerDeviceId: 'device-123',
        platform: 'win32'
      });

      deviceMonitor.emitStatus(mockSocket, false, '', 'USB');

      expect(mockSocket.emit).toHaveBeenCalledWith('printer_status_update', expect.objectContaining({
        printerName: 'Epson L6460',
        printerDeviceId: 'device-123',
        isError: false
      }));
    });

    it('bounds and sanitizes telemetry error messages to the backend limit', () => {
      const newline = String.fromCharCode(10);
      const longDiagnostic = `Query Error: token=very-secret${newline}${'x'.repeat(200)}`;
      monitor.emitStatus(mockSocket, true, longDiagnostic, 'USB');

      const [, payload] = mockSocket.emit.mock.calls[0];
      expect(payload.errorMessage).toHaveLength(128);
      expect(payload.errorMessage).not.toContain('very-secret');
      expect(payload.errorMessage).not.toContain(newline);
    });

    it('should emit status OK when printer is healthy (DetectedErrorState: 2)', () => {
      mockExecFile.mockImplementation((cmd, args, a3, a4) => {
        const callback = typeof a3 === 'function' ? a3 : a4;
        callback(null, mockCim({ DetectedErrorState: 2, ExtendedDetectedErrorState: 2 }));
      });

      monitor.checkPrinterStatus(mockSocket);

      expect(mockSocket.emit).toHaveBeenCalledWith('printer_status_update', expect.objectContaining({
        isError: false,
        errorMessage: '',
        printerName: 'TestPrinter'
      }));
    });

    it('should emit status OK for corroborated Epson L6460 payload shape', () => {
      mockExecFile.mockImplementation((cmd, args, a3, a4) => {
        const callback = typeof a3 === 'function' ? a3 : a4;
        callback(null, JSON.stringify({
          PrinterStatus: 3,
          ExtendedPrinterStatus: 2,
          DetectedErrorState: 0,
          ExtendedDetectedErrorState: 0,
          WorkOffline: false,
          PortName: '192.168.1.7'
        }));
      });

      monitor.checkPrinterStatus(mockSocket);

      expect(mockSocket.emit).toHaveBeenCalledWith('printer_status_update', expect.objectContaining({
        isError: false,
        errorMessage: '',
        connectionType: 'Network',
        printerName: 'TestPrinter'
      }));
    });

    it('should emit status OK for corroborated HP M1136 payload shape', () => {
      mockExecFile.mockImplementation((cmd, args, a3, a4) => {
        const callback = typeof a3 === 'function' ? a3 : a4;
        callback(null, JSON.stringify({
          PrinterStatus: 3,
          ExtendedPrinterStatus: 2,
          DetectedErrorState: 0,
          ExtendedDetectedErrorState: 0,
          WorkOffline: false,
          PortName: 'USB011'
        }));
      });

      monitor.checkPrinterStatus(mockSocket);

      expect(mockSocket.emit).toHaveBeenCalledWith('printer_status_update', expect.objectContaining({
        isError: false,
        errorMessage: '',
        connectionType: 'USB',
        printerName: 'TestPrinter'
      }));
    });

    it('should emit status OK for corroborated Canon UFR II payload shape', () => {
      mockExecFile.mockImplementation((cmd, args, a3, a4) => {
        const callback = typeof a3 === 'function' ? a3 : a4;
        callback(null, JSON.stringify({
          PrinterStatus: 3,
          ExtendedPrinterStatus: 2,
          DetectedErrorState: 0,
          ExtendedDetectedErrorState: 0,
          WorkOffline: false,
          PortName: 'USB001'
        }));
      });

      monitor.checkPrinterStatus(mockSocket);

      expect(mockSocket.emit).toHaveBeenCalledWith('printer_status_update', expect.objectContaining({
        isError: false,
        errorMessage: '',
        connectionType: 'USB',
        printerName: 'TestPrinter'
      }));
    });

    it('should emit Printer State Unknown on uncorroborated DetectedErrorState 0 (Unknown)', () => {
      mockExecFile.mockImplementation((cmd, args, a3, a4) => {
        const callback = typeof a3 === 'function' ? a3 : a4;
        callback(null, 'PrinterStatus: 3, DetectedErrorState: 0');
      });

      monitor.checkPrinterStatus(mockSocket);

      expect(mockSocket.emit).toHaveBeenCalledWith('printer_status_update', expect.objectContaining({
        isError: true,
        errorMessage: 'Printer WorkOffline State Unknown',
        printerName: 'TestPrinter'
      }));
    });

    it('should emit Printer Error on DetectedErrorState 1 (Other)', () => {
      mockExecFile.mockImplementation((cmd, args, a3, a4) => {
        const callback = typeof a3 === 'function' ? a3 : a4;
        callback(null, mockCim({ DetectedErrorState: 1 }));
      });

      monitor.checkPrinterStatus(mockSocket);

      expect(mockSocket.emit).toHaveBeenCalledWith('printer_status_update', expect.objectContaining({
        isError: true,
        errorMessage: 'Printer Error',
        printerName: 'TestPrinter'
      }));
    });

    it('should emit Paper Out error', () => {
      mockExecFile.mockImplementation((cmd, args, a3, a4) => {
        const callback = typeof a3 === 'function' ? a3 : a4;
        callback(null, mockCim({ DetectedErrorState: 4 }));
      });

      monitor.checkPrinterStatus(mockSocket);

      expect(mockSocket.emit).toHaveBeenCalledWith('printer_status_update', expect.objectContaining({
        isError: true,
        errorMessage: 'Out of Paper'
      }));
    });

    it('should emit Paper Jam error on DetectedErrorState 8', () => {
      mockExecFile.mockImplementation((cmd, args, a3, a4) => {
        const callback = typeof a3 === 'function' ? a3 : a4;
        callback(null, mockCim({ DetectedErrorState: 8 }));
      });

      monitor.checkPrinterStatus(mockSocket);

      expect(mockSocket.emit).toHaveBeenCalledWith('printer_status_update', expect.objectContaining({
        isError: true,
        errorMessage: 'Paper Jam'
      }));
    });

    it('should emit Low Toner warning (isError: false) on DetectedErrorState 5', () => {
      mockExecFile.mockImplementation((cmd, args, a3, a4) => {
        const callback = typeof a3 === 'function' ? a3 : a4;
        callback(null, mockCim({ DetectedErrorState: 5 }));
      });

      monitor.checkPrinterStatus(mockSocket);

      expect(mockSocket.emit).toHaveBeenCalledWith('printer_status_update', expect.objectContaining({
        isError: false,
        isWarning: true,
        warningMessage: 'Low Toner',
        errorMessage: ''
      }));
    });

    it('should emit Low Paper warning (isError: false) on DetectedErrorState 3', () => {
      mockExecFile.mockImplementation((cmd, args, a3, a4) => {
        const callback = typeof a3 === 'function' ? a3 : a4;
        callback(null, mockCim({ DetectedErrorState: 3 }));
      });

      monitor.checkPrinterStatus(mockSocket);

      expect(mockSocket.emit).toHaveBeenCalledWith('printer_status_update', expect.objectContaining({
        isError: false,
        isWarning: true,
        warningMessage: 'Low Paper',
        errorMessage: ''
      }));
    });

    it('should emit healthy status on DetectedErrorState 2 (No Error)', () => {
      mockExecFile.mockImplementation((cmd, args, a3, a4) => {
        const callback = typeof a3 === 'function' ? a3 : a4;
        callback(null, mockCim({ DetectedErrorState: 2, ExtendedDetectedErrorState: 2 }));
      });

      monitor.checkPrinterStatus(mockSocket);

      expect(mockSocket.emit).toHaveBeenCalledWith('printer_status_update', expect.objectContaining({
        isError: false,
        errorMessage: ''
      }));
    });

    it('should emit Door Open error on DetectedErrorState 7', () => {
      mockExecFile.mockImplementation((cmd, args, a3, a4) => {
        const callback = typeof a3 === 'function' ? a3 : a4;
        callback(null, mockCim({ DetectedErrorState: 7 }));
      });

      monitor.checkPrinterStatus(mockSocket);

      expect(mockSocket.emit).toHaveBeenCalledWith('printer_status_update', expect.objectContaining({
        isError: true,
        errorMessage: 'Door Open'
      }));
    });

    it('should emit Printer Offline error on WorkOffline True', () => {
      mockExecFile.mockImplementation((cmd, args, a3, a4) => {
        const callback = typeof a3 === 'function' ? a3 : a4;
        callback(null, mockCim({ WorkOffline: true }));
      });

      monitor.checkPrinterStatus(mockSocket);

      expect(mockSocket.emit).toHaveBeenCalledWith('printer_status_update', expect.objectContaining({
        isError: true,
        errorMessage: 'Printer Offline'
      }));
    });

    it('should emit Printer Busy error on non-idle PrinterStatus 4', () => {
      mockExecFile.mockImplementation((cmd, args, a3, a4) => {
        const callback = typeof a3 === 'function' ? a3 : a4;
        callback(null, mockCim({ PrinterStatus: 4 }));
      });

      monitor.checkPrinterStatus(mockSocket);

      expect(mockSocket.emit).toHaveBeenCalledWith('printer_status_update', expect.objectContaining({
        isError: true,
        errorMessage: 'Printer Busy'
      }));
    });

    it('should emit Printer Paused error on ExtendedPrinterStatus 8', () => {
      mockExecFile.mockImplementation((cmd, args, a3, a4) => {
        const callback = typeof a3 === 'function' ? a3 : a4;
        callback(null, mockCim({ ExtendedPrinterStatus: 8 }));
      });

      monitor.checkPrinterStatus(mockSocket);

      expect(mockSocket.emit).toHaveBeenCalledWith('printer_status_update', expect.objectContaining({
        isError: true,
        errorMessage: 'Printer Paused'
      }));
    });

    it('should emit missing or renamed queue error when PowerShell returns empty output', () => {
      mockExecFile.mockImplementation((cmd, args, a3, a4) => {
        const callback = typeof a3 === 'function' ? a3 : a4;
        callback(null, '   \r\n');
      });

      monitor.checkPrinterStatus(mockSocket);

      expect(mockSocket.emit).toHaveBeenCalledWith('printer_status_update', expect.objectContaining({
        isError: true,
        errorMessage: 'Printer Queue Missing or Renamed',
        printerName: 'TestPrinter'
      }));
    });

    it('logs bounded process diagnostics and remains fail-closed when PowerShell fails', () => {
      const logSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
      const error = new Error('PowerShell execution failed at C:\\private\\agent.exe');
      error.code = 'ETIMEDOUT';
      error.errno = -1;
      error.syscall = 'spawn powershell.exe';
      error.killed = true;
      error.signal = 'SIGTERM';
      mockExecFile.mockImplementation((cmd, args, a3, a4) => {
        const callback = typeof a3 === 'function' ? a3 : a4;
        callback(error, '', 'token=do-not-log\\r\\nC:\\private\\diagnostic.txt');
      });

      try {
        monitor.checkPrinterStatus(mockSocket);

        expect(mockSocket.emit).toHaveBeenCalledWith('printer_status_update', expect.objectContaining({
          isError: true,
          errorMessage: expect.stringContaining('PowerShell execution failed')
        }));
        expect(logSpy).toHaveBeenCalledTimes(1);
        const logged = logSpy.mock.calls[0][0];
        expect(logged).toContain('ETIMEDOUT');
        expect(logged).toContain('SIGTERM');
        expect(logged).toContain('token=[REDACTED]');
        expect(logged).not.toContain('do-not-log');
        expect(logged).not.toContain('C:\\private');
        expect(logged.length).toBeLessThan(1000);
      } finally {
        logSpy.mockRestore();
      }
    });

    it('executes PowerShell with 10-second timeout, 1MB maxBuffer, windowsHide, and ExecutionPolicy Bypass', () => {
      mockExecFile.mockImplementation((cmd, args, opts, cb) => {
        const callback = typeof opts === 'function' ? opts : cb;
        callback(null, mockCim());
      });

      monitor.checkPrinterStatus(mockSocket);

      expect(mockExecFile).toHaveBeenCalledTimes(1);
      const [cmd, args, opts] = mockExecFile.mock.calls[0];
      expect(cmd).toBe('powershell.exe');
      expect(args).toEqual([
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        expect.stringContaining('$ErrorActionPreference = \'Stop\'')
      ]);
      expect(opts).toEqual({
        timeout: 10000,
        maxBuffer: 1024 * 1024,
        windowsHide: true
      });
    });

    it('prevents overlapping checkPrinterStatus executions while a query is in progress', () => {
      let pendingCallback;
      mockExecFile.mockImplementation((cmd, args, opts, cb) => {
        pendingCallback = typeof opts === 'function' ? opts : cb;
      });

      monitor.checkPrinterStatus(mockSocket);
      expect(mockExecFile).toHaveBeenCalledTimes(1);

      // Second call while first is in-flight
      monitor.checkPrinterStatus(mockSocket);
      expect(mockExecFile).toHaveBeenCalledTimes(1);

      // First query finishes
      pendingCallback(null, mockCim());

      // Subsequent call should now proceed and complete so the shared queue slot is released.
      monitor.checkPrinterStatus(mockSocket);
      expect(mockExecFile).toHaveBeenCalledTimes(2);
      pendingCallback(null, mockCim());
    });

    it('does not emit a Windows status result after monitor disposal', () => {
      let pendingCallback;
      mockExecFile.mockImplementation((cmd, args, opts, callback) => {
        pendingCallback = callback;
      });

      monitor.checkPrinterStatus(mockSocket);
      expect(typeof pendingCallback).toBe("function");

      monitor.dispose();
      pendingCallback(null, mockCim());

      expect(mockSocket.emit).not.toHaveBeenCalled();
      expect(monitor.isCheckingStatus).toBe(false);
    });

    it('does not start the second Linux query when the first callback is stale', () => {
      let firstCallback;
      mockExecFile.mockImplementation((cmd, args, opts, callback) => {
        firstCallback = callback;
      });
      const linuxMonitor = new SpoolerMonitor({
        execFile: mockExecFile,
        printerName: 'TestPrinter',
        platform: 'linux'
      });

      linuxMonitor.checkPrinterStatus(mockSocket);
      expect(mockExecFile).toHaveBeenCalledTimes(1);

      linuxMonitor.dispose();
      firstCallback(null, 'device for TestPrinter: usb://EPSON/L6460');

      expect(mockExecFile).toHaveBeenCalledTimes(1);
      expect(mockSocket.emit).not.toHaveBeenCalled();
    });

    it('does not emit a Linux status result when the second callback is stale', () => {
      const callbacks = [];
      mockExecFile.mockImplementation((cmd, args, opts, callback) => {
        callbacks.push(callback);
      });
      const linuxMonitor = new SpoolerMonitor({
        execFile: mockExecFile,
        printerName: 'TestPrinter',
        platform: 'linux'
      });

      linuxMonitor.checkPrinterStatus(mockSocket);
      expect(callbacks).toHaveLength(1);
      callbacks[0](null, 'device for TestPrinter: usb://EPSON/L6460');
      expect(callbacks).toHaveLength(2);

      linuxMonitor.dispose();
      callbacks[1](null, 'printer TestPrinter is idle.');

      expect(mockSocket.emit).not.toHaveBeenCalled();
      expect(linuxMonitor.isCheckingStatus).toBe(false);
    });

    it('should detect USB connection for USB019 or USB-prefixed port', () => {
      mockExecFile.mockImplementation((cmd, args, a3, a4) => {
        const callback = typeof a3 === 'function' ? a3 : a4;
        callback(null, 'PrinterStatus : 3\r\nPortName : USB019\r\nWorkOffline : False');
      });

      monitor.checkPrinterStatus(mockSocket);

      expect(mockSocket.emit).toHaveBeenCalledWith('printer_status_update', expect.objectContaining({
        printerName: 'TestPrinter',
        connectionType: 'USB',
        telemetry: expect.objectContaining({
          connectionType: 'USB',
          portName: 'USB019'
        }),
        timestamp: expect.any(String)
      }));
    });

    it('should detect Network connection for TCP/IP or WSD port', () => {
      mockExecFile.mockImplementation((cmd, args, a3, a4) => {
        const callback = typeof a3 === 'function' ? a3 : a4;
        callback(null, 'PrinterStatus : 3\r\nPortName : IP_192.168.1.150\r\nWorkOffline : False');
      });

      monitor.checkPrinterStatus(mockSocket);

      expect(mockSocket.emit).toHaveBeenCalledWith('printer_status_update', expect.objectContaining({
        printerName: 'TestPrinter',
        connectionType: 'Network',
        telemetry: expect.objectContaining({
          connectionType: 'Network',
          portName: 'IP_192.168.1.150'
        }),
        timestamp: expect.any(String)
      }));
    });

    it('should classify unrecognized or missing port as Unknown', () => {
      mockExecFile.mockImplementation((cmd, args, a3, a4) => {
        const callback = typeof a3 === 'function' ? a3 : a4;
        callback(null, 'PrinterStatus : 3\r\nPortName : PORTPROMPT:\r\nWorkOffline : False');
      });

      monitor.checkPrinterStatus(mockSocket);

      expect(mockSocket.emit).toHaveBeenCalledWith('printer_status_update', expect.objectContaining({
        printerName: 'TestPrinter',
        connectionType: 'Unknown',
        telemetry: expect.objectContaining({
          connectionType: 'Unknown'
        }),
        timestamp: expect.any(String)
      }));
    });
  });

  describe('classifyConnection', () => {
    it('classifies USB ports correctly', () => {
      expect(SpoolerMonitor.classifyConnection('USB019')).toBe('USB');
      expect(SpoolerMonitor.classifyConnection('USB001')).toBe('USB');
      expect(SpoolerMonitor.classifyConnection('usb://EPSON/L6460')).toBe('USB');
    });

    it('classifies Network ports correctly', () => {
      expect(SpoolerMonitor.classifyConnection('IP_192.168.1.100')).toBe('Network');
      expect(SpoolerMonitor.classifyConnection('192.168.1.50')).toBe('Network');
      expect(SpoolerMonitor.classifyConnection('WSD-abcd-1234')).toBe('Network');
      expect(SpoolerMonitor.classifyConnection('TCP_PRINTER')).toBe('Network');
      expect(SpoolerMonitor.classifyConnection('socket://192.168.1.50:9100')).toBe('Network');
      expect(SpoolerMonitor.classifyConnection('ipp://printer.local/ipp/print')).toBe('Network');
    });

    it('classifies unrecognized or empty ports as Unknown', () => {
      expect(SpoolerMonitor.classifyConnection('PORTPROMPT:')).toBe('Unknown');
      expect(SpoolerMonitor.classifyConnection('nul:')).toBe('Unknown');
      expect(SpoolerMonitor.classifyConnection('COM1:')).toBe('Unknown');
      expect(SpoolerMonitor.classifyConnection('LPT1:')).toBe('Unknown');
      expect(SpoolerMonitor.classifyConnection('')).toBe('Unknown');
      expect(SpoolerMonitor.classifyConnection(null)).toBe('Unknown');
      expect(SpoolerMonitor.classifyConnection(undefined)).toBe('Unknown');
    });
  });

  describe('startPollingJob', () => {
    it('should emit physical success when job is cleared from queue', () => {
      const jobId = 'job123';

      let callCount = 0;
      mockExecFile.mockImplementation((cmd, args, a3, a4) => {
        const callback = typeof a3 === 'function' ? a3 : a4;
        if (args.join(' ').includes('Get-WinEvent')) {
          callback(null, JSON.stringify({ DocumentName: 'temp.pdf', PrinterName: 'TestPrinter', PagesPrinted: 1 }));
          return;
        }
        callCount++;
        if (callCount === 1) {
          // First poll: Job is in queue
          callback(null, JSON.stringify({ DocumentName: jobId, JobStatus: 'Printing' }));
        } else {
          // Second poll: Job is gone (success)
          callback(null, '');
        }
      });

      monitor.startPollingJob(jobId, 'temp.pdf', mockSocket);

      // Advance timers by 2 seconds (1st poll: in queue)
      jest.advanceTimersByTime(2000);
      expect(mockSocket.emit).not.toHaveBeenCalledWith('print_physical_success', expect.any(Object));

      // Advance timers by 2 seconds (2nd poll: cleared from queue)
      jest.advanceTimersByTime(2000);
      expect(mockSocket.emit).toHaveBeenCalledWith('print_physical_success', expect.objectContaining({ jobId }));
      expect(fs.unlinkSync).toHaveBeenCalledWith('temp.pdf');
    });

    it('keeps a never-observed fast-clearing job ambiguous instead of reporting false success', () => {
      const jobId = 'job-fast-clear';

      // The queue is empty on every poll: there is no positive evidence that
      // this particular job entered the spooler or physically completed.
      mockExecFile.mockImplementation((cmd, args, a3, a4) => {
        const callback = typeof a3 === 'function' ? a3 : a4;
        callback(null, '');
      });

      monitor.startPollingJob(jobId, 'temp.pdf', mockSocket, {}, { maxAttempts: 60 });

      jest.advanceTimersByTime(6000);
      expect(mockSocket.emit).not.toHaveBeenCalledWith('print_physical_success', expect.any(Object));

      // The bounded polling window ends in AMBIGUOUS, not COMPLETED.
      jest.advanceTimersByTime(116000);
      expect(mockSocket.emit).toHaveBeenCalledWith('print_physical_ambiguous', expect.objectContaining({
        jobId,
        wasSeenInQueue: false,
        reason: 'Spooler timeout; no correlated PrintService completion evidence'
      }));
      expect(mockSocket.emit).not.toHaveBeenCalledWith('print_physical_success', expect.any(Object));
    });

    it('accepts Event 307 only for exact document and printer after spooler timeout', () => {
      const jobId = 'job-event-307';
      mockExecFile.mockImplementation((cmd, args, a3, a4) => {
        const callback = typeof a3 === 'function' ? a3 : a4;
        const script = args.join(' ');
        if (script.includes('Get-WinEvent')) {
          callback(null, JSON.stringify({ DocumentName: 'temp.pdf', PrinterName: 'TestPrinter', PagesPrinted: 1 }));
        } else {
          callback(null, '');
        }
      });

      monitor.startPollingJob(jobId, 'C:\\jobs\\temp.pdf', mockSocket, {}, { maxAttempts: 60 });
      jest.advanceTimersByTime(122000);

      expect(mockSocket.emit).toHaveBeenCalledWith('print_physical_success', expect.objectContaining({
        jobId,
        completionEvidence: 'windows_printservice_event_307'
      }));
      expect(mockSocket.emit).not.toHaveBeenCalledWith('print_physical_ambiguous', expect.any(Object));
    });

    it('tracks a generic driver-renamed queue job beyond two minutes until it clears', () => {
      const jobId = 'job-long-running';
      const dispatchStartedAt = new Date().toISOString();
      let queuePolls = 0;
      mockExecFile.mockImplementation((cmd, args, a3, a4) => {
        const callback = typeof a3 === 'function' ? a3 : a4;
        if (args.join(' ').includes('Get-WinEvent')) {
          callback(null, JSON.stringify({ JobId: '206', DocumentName: 'Print Document', PrinterName: 'TestPrinter', PagesPrinted: 12 }));
          return;
        }
        queuePolls++;
        if (queuePolls <= 180) {
          callback(null, JSON.stringify({
            Id: 206,
            DocumentName: 'Print Document',
            JobStatus: 'Printing',
            SubmittedTime: dispatchStartedAt,
            TotalPages: 12,
            PagesPrinted: 3
          }));
        } else {
          callback(null, '');
        }
      });

      monitor.startPollingJob(jobId, 'temp.pdf', mockSocket, {}, { dispatchStartedAt });
      jest.advanceTimersByTime(362000);

      expect(queuePolls).toBeGreaterThan(180);
      expect(mockSocket.emit).toHaveBeenCalledWith('print_physical_success', expect.objectContaining({ jobId, wasSeenInQueue: true }));
      expect(mockSocket.emit).not.toHaveBeenCalledWith('print_physical_ambiguous', expect.any(Object));
    });

    it('correlates a generic Event 307 label to the exact spooler JobId after timeout', () => {
      const jobId = 'job-generic-event';
      const dispatchStartedAt = new Date().toISOString();
      mockExecFile.mockImplementation((cmd, args, a3, a4) => {
        const callback = typeof a3 === 'function' ? a3 : a4;
        const script = args.join(' ');
        if (script.includes('Get-WinEvent')) {
          callback(null, JSON.stringify({ JobId: '206', DocumentName: 'Print Document', PrinterName: 'TestPrinter', PagesPrinted: 12 }));
        } else {
          callback(null, JSON.stringify({ Id: 206, DocumentName: 'Print Document', JobStatus: 'Printing', SubmittedTime: dispatchStartedAt }));
        }
      });

      monitor.startPollingJob(jobId, 'C:\\\\jobs\\\\temp.pdf', mockSocket, {}, { dispatchStartedAt, maxAttempts: 1 });
      jest.advanceTimersByTime(4000);

      expect(mockSocket.emit).toHaveBeenCalledWith('print_physical_success', expect.objectContaining({ jobId, completionEvidence: 'windows_printservice_event_307' }));
      expect(mockSocket.emit).not.toHaveBeenCalledWith('print_physical_ambiguous', expect.any(Object));
    });
    it('should emit ambiguous/partial outcome if spooler reports PaperJam after entering queue', () => {
      const jobId = 'job456';

      mockExecFile.mockImplementation((cmd, args, a3, a4) => {
        const callback = typeof a3 === 'function' ? a3 : a4;
        if (args.join(' ').includes('Remove-PrintJob')) {
          callback(null, '');
          return;
        }
        callback(null, JSON.stringify({ DocumentName: jobId, JobStatus: 'PaperJam' }));
      });

      monitor.startPollingJob(jobId, 'temp.pdf', mockSocket);

      jest.advanceTimersByTime(2000);
      expect(mockSocket.emit).not.toHaveBeenCalledWith('print_physical_error', expect.any(Object));
      expect(mockSocket.emit).toHaveBeenCalledWith('print_physical_ambiguous', expect.objectContaining({ jobId, error: 'PaperJam', wasSeenInQueue: true }));
      expect(fs.unlinkSync).toHaveBeenCalledWith('temp.pdf');
    });

    it('should timeout and emit physical error if job stays in queue > 2 minutes', () => {
      const jobId = 'job789';

      mockExecFile.mockImplementation((cmd, args, a3, a4) => {
        const callback = typeof a3 === 'function' ? a3 : a4;
        callback(null, JSON.stringify({ DocumentName: jobId, JobStatus: 'Printing' }));
      });

      monitor.startPollingJob(jobId, 'temp.pdf', mockSocket, {}, { maxAttempts: 60 });

      // Advance by 120 seconds (60 intervals of 2000ms)
      jest.advanceTimersByTime(120000);
      expect(mockSocket.emit).not.toHaveBeenCalledWith('print_physical_ambiguous', expect.any(Object));

      // Advance past 120 seconds
      jest.advanceTimersByTime(2000);
      expect(mockSocket.emit).toHaveBeenCalledWith('print_physical_ambiguous', expect.objectContaining({ jobId }));
    });

    it('requires Event 307 in Windows non-empty queue fallback when other jobs remain in spooler', () => {
      const jobId = 'job-nonempty-307';
      const winMonitor = new SpoolerMonitor({
        execFile: mockExecFile,
        printerName: 'TestPrinter',
        platform: 'win32'
      });

      let pollCount = 0;
      let allowEvent307 = false;
      mockExecFile.mockImplementation((cmd, args, a3, a4) => {
        const callback = typeof a3 === 'function' ? a3 : a4;
        const script = args[args.length - 1] || '';
        if (script.includes('Get-WinEvent')) {
          const events = allowEvent307
            ? [{ JobId: '77', DocumentName: 'temp.pdf', PrinterName: 'TestPrinter', PagesPrinted: 2 }]
            : [];
          callback(null, events.length ? JSON.stringify(events) : '');
          return;
        }
        pollCount++;
        if (pollCount === 1) {
          callback(null, JSON.stringify([
            { Id: 77, DocumentName: jobId, JobStatus: 'Printing' },
            { Id: 78, DocumentName: 'other-customer-job', JobStatus: 'Printing' }
          ]));
          return;
        }
        callback(null, JSON.stringify([{ Id: 78, DocumentName: 'other-customer-job', JobStatus: 'Printing' }]));
      });

      winMonitor.startPollingJob(jobId, 'temp.pdf', mockSocket);
      jest.advanceTimersByTime(2000);
      jest.advanceTimersByTime(2000);
      expect(mockSocket.emit).not.toHaveBeenCalledWith('print_physical_success', expect.any(Object));

      allowEvent307 = true;
      jest.advanceTimersByTime(2000);
      expect(mockSocket.emit).toHaveBeenCalledWith('print_physical_success', expect.objectContaining({
        jobId,
        completionEvidence: 'windows_printservice_event_307',
        wasSeenInQueue: true,
        spoolerJobId: '77'
      }));
    });
  });

  describe('shared Windows inventory status', () => {
    it('emits current idle status from a shared inventory record without another PowerShell call', () => {
      const deviceMonitor = new SpoolerMonitor({
        execFile: mockExecFile,
        printerName: 'TestPrinter',
        printerDeviceId: 'device-123',
        platform: 'win32'
      });
      const record = {
        windowsPrinterName: 'TestPrinter',
        portName: '192.168.1.7',
        connectionType: 'Network',
        printerStatus: 3,
        extendedPrinterStatus: 2,
        detectedErrorState: 0,
        extendedDetectedErrorState: 0,
        workOffline: false
      };

      deviceMonitor.checkPrinterStatusFromInventory(mockSocket, record);

      expect(mockExecFile).not.toHaveBeenCalled();
      expect(mockSocket.emit).toHaveBeenCalledWith('printer_status_update', expect.objectContaining({
        printerName: 'TestPrinter',
        printerDeviceId: 'device-123',
        isError: false,
        errorMessage: '',
        connectionType: 'Network',
        telemetry: expect.objectContaining({ portName: '192.168.1.7' })
      }));
    });

    it('preserves non-blocking low-paper warning from shared fleet inventory telemetry', () => {
      const deviceMonitor = new SpoolerMonitor({
        execFile: mockExecFile,
        printerName: 'TestPrinter',
        printerDeviceId: 'device-123',
        platform: 'win32'
      });

      deviceMonitor.checkPrinterStatusFromInventory(mockSocket, {
        windowsPrinterName: 'TestPrinter',
        portName: 'USB001',
        connectionType: 'USB',
        printerStatus: 3,
        extendedPrinterStatus: 2,
        detectedErrorState: 3,
        extendedDetectedErrorState: 0,
        workOffline: false
      });

      expect(mockSocket.emit).toHaveBeenCalledWith('printer_status_update', expect.objectContaining({
        printerDeviceId: 'device-123',
        isError: false,
        isWarning: true,
        warningMessage: 'Low Paper',
        errorMessage: ''
      }));
      expect(mockExecFile).not.toHaveBeenCalled();
    });
    it('clears stale port metadata when the queue is not present in the shared inventory', () => {
      monitor.portName = 'USB001';
      monitor.connectionType = 'USB';

      monitor.checkPrinterStatusFromInventory(mockSocket, {
        windowsPrinterName: 'Different Printer',
        portName: 'USB001',
        printerStatus: 3,
        extendedPrinterStatus: 2,
        detectedErrorState: 0,
        extendedDetectedErrorState: 0,
        workOffline: false
      });

      expect(mockSocket.emit).toHaveBeenCalledWith('printer_status_update', expect.objectContaining({
        printerName: 'TestPrinter',
        isError: true,
        errorMessage: 'Printer Queue Missing or Renamed',
        connectionType: 'Unknown',
        telemetry: expect.objectContaining({ portName: undefined })
      }));
      expect(mockExecFile).not.toHaveBeenCalled();
    });

    it('fails closed for offline or incomplete telemetry from the shared inventory', () => {
      monitor.checkPrinterStatusFromInventory(mockSocket, {
        windowsPrinterName: 'TestPrinter',
        portName: 'USB001',
        printerStatus: 7,
        extendedPrinterStatus: 7,
        detectedErrorState: 0,
        extendedDetectedErrorState: 0,
        workOffline: true
      });

      expect(mockSocket.emit).toHaveBeenCalledWith('printer_status_update', expect.objectContaining({
        printerName: 'TestPrinter',
        isError: true,
        errorMessage: 'Printer Offline'
      }));
      expect(mockExecFile).not.toHaveBeenCalled();
    });
  });

  describe('UP-03 Event 307 timeout and reconnect race hardening', () => {
    it('1 & 2. Keeps job in activePollingJobIds during pending Event 307 verification so reconnect defers, then emits single success on match and cleans up', () => {
      const jobId = 'job-307-pending-ok';
      let pendingEvent307Callback = null;
      const mockJournal = {
        isCorrupted: false,
        getJob: jest.fn(() => ({ jobId, state: 'SPOOLER_ACCEPTED' })),
        recordCompleted: jest.fn(),
        recordAmbiguous: jest.fn()
      };
      const winMonitor = new SpoolerMonitor({
        execFile: mockExecFile,
        printerName: 'TestPrinter',
        platform: 'win32',
        journal: mockJournal
      });

      mockExecFile.mockImplementation((cmd, args, a3, a4) => {
        const callback = typeof a3 === 'function' ? a3 : a4;
        const script = args.join(' ');
        if (script.includes('Get-WinEvent')) {
          pendingEvent307Callback = callback;
          return;
        }
        callback(null, '');
      });

      winMonitor.startPollingJob(jobId, 'C:\\jobs\\doc307.pdf', mockSocket, {}, { maxAttempts: 1 });
      expect(winMonitor.isPollingJob(jobId)).toBe(true);

      // Tick 1: queue poll, Tick 2: timeout -> starts async Get-WinEvent without deleting activePollingJobIds
      jest.advanceTimersByTime(4000);
      expect(typeof pendingEvent307Callback).toBe('function');
      expect(winMonitor.isPollingJob(jobId)).toBe(true);
      expect(mockSocket.emit).not.toHaveBeenCalled();

      // Concurrent reconnect while Event 307 verification is still in flight
      processReconcileActiveJobs({
        requestId: 'req-race-1',
        jobIds: [jobId],
        journal: mockJournal,
        socket: mockSocket,
        isJobActive: (id) => winMonitor.isPollingJob(id)
      });
      expect(mockSocket.emit).not.toHaveBeenCalled();

      // Async Event 307 verification finishes with matching print event
      pendingEvent307Callback(null, JSON.stringify({
        DocumentName: 'doc307.pdf',
        PrinterName: 'TestPrinter',
        PagesPrinted: 2
      }));

      expect(winMonitor.isPollingJob(jobId)).toBe(false);
      expect(mockJournal.recordCompleted).toHaveBeenCalledTimes(1);
      expect(mockJournal.recordAmbiguous).not.toHaveBeenCalled();
      expect(mockSocket.emit).toHaveBeenCalledTimes(1);
      expect(mockSocket.emit).toHaveBeenCalledWith('print_physical_success', expect.objectContaining({
        jobId,
        completionEvidence: 'windows_printservice_event_307'
      }));
    });

    it('3. Handles Event 307 PowerShell timeout/error by emitting fail-closed ambiguity once and clearing activePollingJobIds', () => {
      const jobId = 'job-307-cmd-timeout';
      let pendingEvent307Callback = null;
      const mockJournal = {
        isCorrupted: false,
        getJob: jest.fn(() => ({ jobId, state: 'SPOOLER_ACCEPTED' })),
        recordCompleted: jest.fn(),
        recordAmbiguous: jest.fn()
      };
      const winMonitor = new SpoolerMonitor({
        execFile: mockExecFile,
        printerName: 'TestPrinter',
        platform: 'win32',
        journal: mockJournal
      });

      mockExecFile.mockImplementation((cmd, args, a3, a4) => {
        const callback = typeof a3 === 'function' ? a3 : a4;
        if (args.join(' ').includes('Get-WinEvent')) {
          pendingEvent307Callback = callback;
          return;
        }
        callback(null, JSON.stringify({ Id: 41, DocumentName: jobId, JobStatus: 'Printing' }));
      });

      winMonitor.startPollingJob(jobId, 'C:\\jobs\\timeout.pdf', mockSocket, {}, { maxAttempts: 1 });
      jest.advanceTimersByTime(4000);

      expect(winMonitor.isPollingJob(jobId)).toBe(true);
      const timeoutErr = Object.assign(new Error('Command timed out'), { code: 'ETIMEDOUT' });
      pendingEvent307Callback(timeoutErr, '');

      expect(winMonitor.isPollingJob(jobId)).toBe(false);
      expect(mockJournal.recordCompleted).not.toHaveBeenCalled();
      expect(mockJournal.recordAmbiguous).toHaveBeenCalledTimes(1);
      expect(mockSocket.emit).toHaveBeenCalledTimes(1);
      expect(mockSocket.emit).toHaveBeenCalledWith('print_physical_ambiguous', expect.objectContaining({
        jobId,
        wasSeenInQueue: true
      }));
    });

    it('4. Rejects non-matching Event 307 evidence on timeout, emits single ambiguity, and cleans up active state', () => {
      const jobId = 'job-307-rejected';
      let pendingEvent307Callback = null;
      const mockJournal = {
        isCorrupted: false,
        recordCompleted: jest.fn(),
        recordAmbiguous: jest.fn()
      };
      const winMonitor = new SpoolerMonitor({
        execFile: mockExecFile,
        printerName: 'TestPrinter',
        platform: 'win32',
        journal: mockJournal
      });

      mockExecFile.mockImplementation((cmd, args, a3, a4) => {
        const callback = typeof a3 === 'function' ? a3 : a4;
        if (args.join(' ').includes('Get-WinEvent')) {
          pendingEvent307Callback = callback;
          return;
        }
        callback(null, '');
      });

      winMonitor.startPollingJob(jobId, 'C:\\jobs\\expected.pdf', mockSocket, {}, { maxAttempts: 1 });
      jest.advanceTimersByTime(4000);
      expect(winMonitor.isPollingJob(jobId)).toBe(true);

      // Different document name -> Event 307 rejected
      pendingEvent307Callback(null, JSON.stringify({
        DocumentName: 'other-job.pdf',
        PrinterName: 'TestPrinter',
        PagesPrinted: 1
      }));

      expect(winMonitor.isPollingJob(jobId)).toBe(false);
      expect(mockJournal.recordCompleted).not.toHaveBeenCalled();
      expect(mockJournal.recordAmbiguous).toHaveBeenCalledTimes(1);
      expect(mockSocket.emit).toHaveBeenCalledTimes(1);
      expect(mockSocket.emit).toHaveBeenCalledWith('print_physical_ambiguous', expect.objectContaining({
        jobId,
        wasSeenInQueue: false
      }));
    });

    it('5 & 6. Prevents duplicate completion/ambiguity events and cleans up activePollingJobIds even if journal persistence throws', () => {
      const jobId = 'job-307-dedup';
      const capturedEventCallbacks = [];
      const throwingJournal = {
        recordCompleted: jest.fn(() => { throw new Error('disk locked'); }),
        recordAmbiguous: jest.fn(() => { throw new Error('disk locked'); })
      };
      const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
      const winMonitor = new SpoolerMonitor({
        execFile: mockExecFile,
        printerName: 'TestPrinter',
        platform: 'win32',
        journal: throwingJournal
      });

      try {
        mockExecFile.mockImplementation((cmd, args, a3, a4) => {
          const callback = typeof a3 === 'function' ? a3 : a4;
          if (args.join(' ').includes('Get-WinEvent')) {
            capturedEventCallbacks.push(callback);
            return;
          }
          callback(null, '');
        });

        winMonitor.startPollingJob(jobId, 'C:\\jobs\\dedup.pdf', mockSocket, {}, { maxAttempts: 1 });
        jest.advanceTimersByTime(4000);
        expect(capturedEventCallbacks).toHaveLength(1);
        expect(winMonitor.isPollingJob(jobId)).toBe(true);

        // Invoke matched callback -> fail-closed to ambiguity once when journal completion throws, and cleans up activePollingJobIds
        capturedEventCallbacks[0](null, JSON.stringify({
          DocumentName: 'dedup.pdf',
          PrinterName: 'TestPrinter',
          PagesPrinted: 1
        }));
        // Any late duplicate callback after settlement is ignored completely
        capturedEventCallbacks[0](new Error('late duplicate error'), '');

        expect(winMonitor.isPollingJob(jobId)).toBe(false);
        expect(mockSocket.emit).toHaveBeenCalledTimes(1);
        expect(mockSocket.emit).toHaveBeenCalledWith('print_physical_ambiguous', expect.objectContaining({
          jobId,
          reason: expect.stringContaining('disk locked')
        }));
        expect(mockSocket.emit).not.toHaveBeenCalledWith('print_physical_success', expect.any(Object));
      } finally {
        errSpy.mockRestore();
      }
    });

    it('7. Fails closed to ambiguity when spooler ID matches but DocumentName is mismatched or PagesPrinted is invalid', () => {
      const dispatchStartedAt = new Date().toISOString();
      const jobId = 'job-307-weak-evidence';
      const mockJournal = {
        isCorrupted: false,
        recordCompleted: jest.fn(),
        recordAmbiguous: jest.fn()
      };
      const winMonitor = new SpoolerMonitor({
        execFile: mockExecFile,
        printerName: 'TestPrinter',
        platform: 'win32',
        journal: mockJournal
      });

      mockExecFile.mockImplementation((cmd, args, a3, a4) => {
        const callback = typeof a3 === 'function' ? a3 : a4;
        if (args.join(' ').includes('Get-WinEvent')) {
          callback(null, JSON.stringify([
            { JobId: '206', DocumentName: 'unrelated.pdf', PrinterName: 'TestPrinter', PagesPrinted: 3 },
            { JobId: '206', DocumentName: 'expected.pdf', PrinterName: 'TestPrinter', PagesPrinted: 0 }
          ]));
          return;
        }
        callback(null, JSON.stringify({ Id: 206, DocumentName: 'Print Document', JobStatus: 'Printing', SubmittedTime: dispatchStartedAt }));
      });

      winMonitor.startPollingJob(jobId, 'C:\\jobs\\expected.pdf', mockSocket, {}, { dispatchStartedAt, maxAttempts: 1 });
      jest.advanceTimersByTime(4000);

      expect(winMonitor.isPollingJob(jobId)).toBe(false);
      expect(mockJournal.recordCompleted).not.toHaveBeenCalled();
      expect(mockJournal.recordAmbiguous).toHaveBeenCalledTimes(1);
      expect(mockSocket.emit).not.toHaveBeenCalledWith('print_physical_success', expect.any(Object));
      expect(mockSocket.emit).toHaveBeenCalledWith('print_physical_ambiguous', expect.objectContaining({
        jobId,
        wasSeenInQueue: true
      }));
    });
  });

  describe('UP-03 Journal persistence failure safety', () => {
    it('never emits print_physical_success when recordCompleted throws synchronously, preserves ambiguity, and cleans up temp file', () => {
      const jobId = 'job-journal-sync-throw';
      const dispatchStartedAt = new Date().toISOString();
      const { JournalPersistenceError } = require('../src/journal');
      const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
      const mockJournal = {
        recordCompleted: jest.fn(() => {
          throw new JournalPersistenceError('ENOSPC: no space left on device');
        }),
        recordAmbiguous: jest.fn()
      };
      const winMonitor = new SpoolerMonitor({
        execFile: mockExecFile,
        printerName: 'TestPrinter',
        platform: 'win32',
        journal: mockJournal
      });

      try {
        mockExecFile.mockImplementation((cmd, args, a3, a4) => {
          const callback = typeof a3 === 'function' ? a3 : a4;
          if (args.join(' ').includes('Get-WinEvent')) {
            callback(null, JSON.stringify({
              JobId: '301',
              DocumentName: 'sync-fail.pdf',
              PrinterName: 'TestPrinter',
              PagesPrinted: 2
            }));
            return;
          }
          callback(null, JSON.stringify({
            Id: 301,
            DocumentName: jobId,
            JobStatus: 'Printing',
            SubmittedTime: dispatchStartedAt
          }));
        });

        winMonitor.startPollingJob(jobId, 'C:\\jobs\\sync-fail.pdf', mockSocket, {}, { dispatchStartedAt, maxAttempts: 1 });
        jest.advanceTimersByTime(4000);

        expect(winMonitor.isPollingJob(jobId)).toBe(false);
        expect(mockJournal.recordCompleted).toHaveBeenCalledTimes(1);
        expect(mockJournal.recordAmbiguous).toHaveBeenCalledTimes(1);
        expect(mockSocket.emit).not.toHaveBeenCalledWith('print_physical_success', expect.any(Object));
        expect(mockSocket.emit).toHaveBeenCalledTimes(1);
        expect(mockSocket.emit).toHaveBeenCalledWith('print_physical_ambiguous', expect.objectContaining({
          jobId,
          wasSeenInQueue: true,
          reason: expect.stringContaining('Durable completion evidence could not be persisted')
        }));
        expect(fs.unlinkSync).toHaveBeenCalledWith('C:\\jobs\\sync-fail.pdf');
      } finally {
        errSpy.mockRestore();
      }
    });

    it('holds active state while recordCompleted rejects asynchronously, emits ambiguity with no unhandled rejection, and cleans up', async () => {
      const jobId = 'job-journal-async-reject';
      let rejectPersist;
      const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
      const unhandledRejections = [];
      const onUnhandled = (err) => unhandledRejections.push(err);
      process.on('unhandledRejection', onUnhandled);

      const mockJournal = {
        recordCompleted: jest.fn(() => new Promise((_, reject) => {
          rejectPersist = reject;
        })),
        recordAmbiguous: jest.fn(() => Promise.reject(new Error('disk still read-only')))
      };
      const winMonitor = new SpoolerMonitor({
        execFile: mockExecFile,
        printerName: 'TestPrinter',
        platform: 'win32',
        journal: mockJournal
      });

      try {
        mockExecFile.mockImplementation((cmd, args, a3, a4) => {
          const callback = typeof a3 === 'function' ? a3 : a4;
          if (args.join(' ').includes('Get-WinEvent')) {
            callback(null, JSON.stringify({
              DocumentName: 'async-fail.pdf',
              PrinterName: 'TestPrinter',
              PagesPrinted: 1
            }));
            return;
          }
          callback(null, '');
        });

        winMonitor.startPollingJob(jobId, 'C:\\jobs\\async-fail.pdf', mockSocket, {}, { maxAttempts: 1 });
        jest.advanceTimersByTime(4000);

        // Async journal write still pending: job remains active, neither success nor ambiguity emitted yet
        expect(winMonitor.isPollingJob(jobId)).toBe(true);
        expect(mockSocket.emit).not.toHaveBeenCalled();

        rejectPersist(new Error('async fsync failed'));
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();

        expect(unhandledRejections).toHaveLength(0);
        expect(winMonitor.isPollingJob(jobId)).toBe(false);
        expect(mockJournal.recordAmbiguous).toHaveBeenCalledTimes(1);
        expect(mockSocket.emit).not.toHaveBeenCalledWith('print_physical_success', expect.any(Object));
        expect(mockSocket.emit).toHaveBeenCalledTimes(1);
        expect(mockSocket.emit).toHaveBeenCalledWith('print_physical_ambiguous', expect.objectContaining({
          jobId,
          reason: expect.stringContaining('async fsync failed')
        }));
        expect(fs.unlinkSync).toHaveBeenCalledWith('C:\\jobs\\async-fail.pdf');
      } finally {
        process.off('unhandledRejection', onUnhandled);
        errSpy.mockRestore();
      }
    });

    it('handles recordAmbiguous sync throws and async rejections without crashing or skipping ambiguity/cleanup', async () => {
      const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
      const unhandledRejections = [];
      const onUnhandled = (err) => unhandledRejections.push(err);
      process.on('unhandledRejection', onUnhandled);

      try {
        // Case A: synchronous throw on recordAmbiguous
        const jobSync = 'job-ambig-sync-throw';
        const syncJournal = {
          recordCompleted: jest.fn(),
          recordAmbiguous: jest.fn(() => { throw new Error('ambiguous write locked'); })
        };
        const syncMonitor = new SpoolerMonitor({
          execFile: mockExecFile,
          printerName: 'TestPrinter',
          platform: 'linux',
          journal: syncJournal
        });
        mockExecFile.mockImplementation((cmd, args, opts, cb) => cb(null, ''));

        syncMonitor.startPollingJob(jobSync, '/tmp/ambig-sync.pdf', mockSocket, {}, { maxAttempts: 1 });
        jest.advanceTimersByTime(4000);

        expect(syncMonitor.isPollingJob(jobSync)).toBe(false);
        expect(mockSocket.emit).toHaveBeenCalledWith('print_physical_ambiguous', expect.objectContaining({ jobId: jobSync }));
        expect(fs.unlinkSync).toHaveBeenCalledWith('/tmp/ambig-sync.pdf');

        // Case B: asynchronous rejection on recordAmbiguous
        mockSocket.emit.mockClear();
        const jobAsync = 'job-ambig-async-reject';
        const asyncJournal = {
          recordCompleted: jest.fn(),
          recordAmbiguous: jest.fn(() => Promise.reject(new Error('async ambiguous error')))
        };
        const asyncMonitor = new SpoolerMonitor({
          execFile: mockExecFile,
          printerName: 'TestPrinter',
          platform: 'linux',
          journal: asyncJournal
        });

        asyncMonitor.startPollingJob(jobAsync, '/tmp/ambig-async.pdf', mockSocket, {}, { maxAttempts: 1 });
        jest.advanceTimersByTime(4000);
        await Promise.resolve();
        await Promise.resolve();

        expect(unhandledRejections).toHaveLength(0);
        expect(asyncMonitor.isPollingJob(jobAsync)).toBe(false);
        expect(mockSocket.emit).toHaveBeenCalledWith('print_physical_ambiguous', expect.objectContaining({ jobId: jobAsync }));
        expect(fs.unlinkSync).toHaveBeenCalledWith('/tmp/ambig-async.pdf');
      } finally {
        process.off('unhandledRejection', onUnhandled);
        errSpy.mockRestore();
      }
    });
  });
});
