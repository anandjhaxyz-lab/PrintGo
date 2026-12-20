'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const JobJournal = require('../src/journal');
const {
  handleDuplicatePhysicalJobReplay,
  processReconcileActiveJobs
} = require('../src/reconnectReconciliation');

describe('UP-03 Printer-Agent Reconnect & Journal Ambiguity Safety', () => {
  let tmpDir;
  let journalPath;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'up03-agent-'));
    journalPath = path.join(tmpDir, 'jobs.journal.json');
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('defers actively printing/polling jobs during reconnect without emitting false print_physical_ambiguous', () => {
    const journal = new JobJournal(journalPath, {
      isProvisioning: true,
      checkKeys: false,
      checkSecret: false
    });
    journal.recordReceived('job-active-1');
    journal.recordDispatchIntent('job-active-1', { printerName: 'Epson L6460' });

    const socket = { emit: jest.fn() };
    processReconcileActiveJobs({
      requestId: 'req-reconnect-1',
      jobIds: ['job-active-1'],
      journal,
      socket,
      isJobActive: (id) => id === 'job-active-1'
    });

    expect(socket.emit).not.toHaveBeenCalled();
  });

  test('emits print_physical_ambiguous after crash for DISPATCH_INTENT, SPOOLER_ACCEPTED, and AMBIGUOUS_REQUIRES_OPERATOR_REVIEW', () => {
    const journal = new JobJournal(journalPath, {
      isProvisioning: true,
      checkKeys: false,
      checkSecret: false
    });
    journal.recordDispatchIntent('job-crash-intent');
    journal.recordSpoolerAccepted('job-crash-spooler');
    journal.recordAmbiguous('job-persisted-amb', { reason: 'PaperJam in tray', wasSeenInQueue: true });

    const unacked = journal.getUnacknowledgedJobs().map((j) => j.jobId);
    expect(unacked).toEqual(expect.arrayContaining([
      'job-crash-intent',
      'job-crash-spooler',
      'job-persisted-amb'
    ]));

    const socket = { emit: jest.fn() };
    processReconcileActiveJobs({
      requestId: 'req-reconnect-2',
      jobIds: ['job-crash-intent', 'job-crash-spooler', 'job-persisted-amb'],
      journal,
      socket,
      isJobActive: () => false
    });

    expect(socket.emit).toHaveBeenCalledTimes(3);
    for (const [eventName] of socket.emit.mock.calls) {
      expect(eventName).toBe('print_physical_ambiguous');
    }
    expect(socket.emit).not.toHaveBeenCalledWith('job_reconciliation_report', expect.any(Object));
  });

  test('propagates mode=simulation on COMPLETED_LOCALLY reconciliation while keeping physical journal completions non-simulation', () => {
    const journal = new JobJournal(journalPath, {
      isProvisioning: true,
      checkKeys: false,
      checkSecret: false
    });
    journal.recordCompleted('job-phys-ok', {
      wasSeenInQueue: true,
      completionEvidence: 'windows_printservice_event_307'
    });
    journal.recordCompleted('job-sim-ok', {
      mode: 'simulation'
    });

    const socket = { emit: jest.fn() };
    processReconcileActiveJobs({
      requestId: 'req-reconnect-3',
      jobIds: ['job-phys-ok', 'job-sim-ok'],
      journal,
      socket,
      isJobActive: () => false
    });

    expect(socket.emit).toHaveBeenCalledTimes(2);
    const physPayload = socket.emit.mock.calls[0][1];
    expect(physPayload).toMatchObject({ jobId: 'job-phys-ok', reconciled: true });
    expect(physPayload.mode).toBeUndefined();

    const simPayload = socket.emit.mock.calls[1][1];
    expect(simPayload).toMatchObject({ jobId: 'job-sim-ok', reconciled: true, mode: 'simulation' });
  });

  test('handleDuplicatePhysicalJobReplay preserves mode=simulation for COMPLETED_LOCALLY/ACKNOWLEDGED simulation entries and preserves physical Event 307 evidence', () => {
    const journal = new JobJournal(journalPath, {
      isProvisioning: true,
      checkKeys: false,
      checkSecret: false
    });
    journal.recordCompleted('job-replay-sim', {
      mode: 'simulation',
      printerDeviceId: 'dev-1',
      windowsPrinterName: 'EPSON L6460 Series'
    });
    journal.recordAcknowledged('job-replay-sim');

    journal.recordCompleted('job-replay-phys', {
      wasSeenInQueue: true,
      completionEvidence: 'windows_printservice_event_307',
      printerDeviceId: 'dev-1',
      windowsPrinterName: 'EPSON L6460 Series'
    });

    const socket = { emit: jest.fn() };
    const binding = { printerDeviceId: 'dev-1', windowsPrinterName: 'EPSON L6460 Series' };

    const simResult = handleDuplicatePhysicalJobReplay({
      jobData: { jobId: 'job-replay-sim', ...binding },
      journal,
      socket,
      deviceBinding: binding
    });
    expect(simResult).toEqual({ handled: true, disposition: 'COMPLETED' });

    const physResult = handleDuplicatePhysicalJobReplay({
      jobData: { jobId: 'job-replay-phys', ...binding },
      journal,
      socket,
      deviceBinding: binding
    });
    expect(physResult).toEqual({ handled: true, disposition: 'COMPLETED' });

    expect(socket.emit).toHaveBeenCalledTimes(2);
    expect(socket.emit).toHaveBeenNthCalledWith(1, 'print_physical_success', {
      jobId: 'job-replay-sim',
      alreadyDispatched: true,
      mode: 'simulation',
      ...binding
    });
    expect(socket.emit).toHaveBeenNthCalledWith(2, 'print_physical_success', {
      jobId: 'job-replay-phys',
      alreadyDispatched: true,
      completionEvidence: 'windows_printservice_event_307',
      wasSeenInQueue: true,
      ...binding
    });
  });

  test('handleDuplicatePhysicalJobReplay fails closed on ambiguous/corrupted entries and passes through non-dispatched jobs', () => {
    const journal = new JobJournal(journalPath, {
      isProvisioning: true,
      checkKeys: false,
      checkSecret: false
    });
    journal.recordReceived('job-received-only');
    journal.recordSpoolerAccepted('job-spooling-amb', { printerName: 'HP M1136' });

    const socket = { emit: jest.fn() };
    expect(handleDuplicatePhysicalJobReplay({
      jobData: { jobId: 'job-missing' },
      journal,
      socket
    })).toEqual({ handled: false, disposition: 'PROCESS' });
    expect(handleDuplicatePhysicalJobReplay({
      jobData: { jobId: 'job-received-only' },
      journal,
      socket
    })).toEqual({ handled: false, disposition: 'PROCESS' });
    expect(socket.emit).not.toHaveBeenCalled();

    const ambResult = handleDuplicatePhysicalJobReplay({
      jobData: { jobId: 'job-spooling-amb' },
      journal,
      socket,
      deviceBinding: { printerDeviceId: 'dev-2', windowsPrinterName: 'HP M1136' }
    });
    expect(ambResult).toEqual({ handled: true, disposition: 'AMBIGUOUS' });
    expect(socket.emit).toHaveBeenCalledWith('print_physical_ambiguous', expect.objectContaining({
      jobId: 'job-spooling-amb',
      wasSeenInQueue: true,
      printerDeviceId: 'dev-2',
      windowsPrinterName: 'HP M1136'
    }));
  });

  test('JobJournal rolls back unpersisted COMPLETED_LOCALLY state on JournalPersistenceError and keeps replay/reconnect AMBIGUOUS', () => {
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const journal = new JobJournal(journalPath, {
      isProvisioning: true,
      checkKeys: false,
      checkSecret: false
    });

    try {
      const jobId = 'job-persist-rollback';
      journal.recordReceived(jobId, { originalName: 'doc.pdf' });
      journal.recordDispatchIntent(jobId, { printerName: 'Epson L6460' });
      journal.recordSpoolerAccepted(jobId, {});

      jest.spyOn(journal, 'save').mockImplementationOnce(() => {
        throw new JobJournal.JournalPersistenceError('Simulated ENOSPC failure');
      });

      expect(() => journal.recordCompleted(jobId, { wasSeenInQueue: true })).toThrow(JobJournal.JournalPersistenceError);

      // In-memory state must remain at SPOOLER_ACCEPTED rather than falsely claiming COMPLETED_LOCALLY
      expect(journal.getJob(jobId).state).toBe('SPOOLER_ACCEPTED');
      expect(journal.getReplayDisposition(jobId)).toBe('AMBIGUOUS');

      // Duplicate delivery and reconnect reconciliation must both fail closed to AMBIGUOUS and refuse redispatch
      const socket = { emit: jest.fn() };
      expect(handleDuplicatePhysicalJobReplay({
        jobData: { jobId },
        journal,
        socket
      })).toEqual({ handled: true, disposition: 'AMBIGUOUS' });
      expect(socket.emit).not.toHaveBeenCalledWith('print_physical_success', expect.any(Object));
      expect(socket.emit).toHaveBeenCalledWith('print_physical_ambiguous', expect.objectContaining({ jobId }));

      socket.emit.mockClear();
      processReconcileActiveJobs({
        requestId: 'req-rollback-check',
        jobIds: [jobId],
        journal,
        socket
      });
      expect(socket.emit).not.toHaveBeenCalledWith('print_physical_success', expect.any(Object));
      expect(socket.emit).toHaveBeenCalledWith('print_physical_ambiguous', expect.objectContaining({ jobId }));
    } finally {
      errSpy.mockRestore();
    }
  });

  test('SpoolerMonitor with real JobJournal emits ambiguity and cleans temp file when save fails during completion', () => {
    jest.useFakeTimers();
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const SpoolerMonitor = require('../src/spooler');
    const journal = new JobJournal(journalPath, {
      isProvisioning: true,
      checkKeys: false,
      checkSecret: false
    });
    const printFile = path.join(tmpDir, 'temp-job.pdf');
    fs.writeFileSync(printFile, '%PDF-1.4\n');

    try {
      const jobId = 'job-spooler-real-journal-err';
      journal.recordReceived(jobId, { originalName: 'temp-job.pdf' });
      journal.recordDispatchIntent(jobId, { printerName: 'TestPrinter' });
      journal.recordSpoolerAccepted(jobId, {});

      jest.spyOn(journal, 'save').mockImplementationOnce(() => {
        throw new JobJournal.JournalPersistenceError('Simulated disk write failure');
      });

      const mockExecFile = jest.fn((cmd, args, a3, a4) => {
        const callback = typeof a3 === 'function' ? a3 : a4;
        if (args.join(' ').includes('Get-WinEvent')) {
          callback(null, JSON.stringify({
            DocumentName: 'temp-job.pdf',
            PrinterName: 'TestPrinter',
            PagesPrinted: 2
          }));
          return;
        }
        callback(null, '');
      });

      const socket = { emit: jest.fn() };
      const monitor = new SpoolerMonitor({
        execFile: mockExecFile,
        printerName: 'TestPrinter',
        platform: 'win32',
        journal
      });

      monitor.startPollingJob(jobId, printFile, socket, {}, { maxAttempts: 1 });
      jest.advanceTimersByTime(4000);

      expect(monitor.isPollingJob(jobId)).toBe(false);
      expect(socket.emit).not.toHaveBeenCalledWith('print_physical_success', expect.any(Object));
      expect(socket.emit).toHaveBeenCalledTimes(1);
      expect(socket.emit).toHaveBeenCalledWith('print_physical_ambiguous', expect.objectContaining({
        jobId,
        reason: expect.stringContaining('Durable completion evidence could not be persisted')
      }));
      expect(fs.existsSync(printFile)).toBe(false);
      expect(journal.getJob(jobId).state).toBe('AMBIGUOUS_REQUIRES_OPERATOR_REVIEW');
      expect(journal.getReplayDisposition(jobId)).toBe('AMBIGUOUS');
    } finally {
      jest.useRealTimers();
      errSpy.mockRestore();
    }
  });
});
