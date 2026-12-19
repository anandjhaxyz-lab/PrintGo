'use strict';

describe('PrintGo Discovery-Only Socket.IO integration', () => {
  const path = require('path');
  const fs = require('fs');
  const testCrypto = require('crypto');
  const testKeyPair = testCrypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
  const alternateKeyPair = testCrypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });

  let mockSocket;
  let mockListeners;
  let mockExecFile;
  let mockAxiosGet;
  let mockQueueEnqueue;
  let mockJournal;
  let mockWriteFileSync;
  let mockUnlinkSync;
  let mockDiscoverWindowsPrinters;
  let mockStatusFromInventory;
  let mockGenerateKeyPair;
  let mockJournalConstructor;
  let moduleLoadError;
  let agent;
  let originalEnv;
  let originalProcessListeners;

  beforeEach(() => {
    jest.resetModules();
    jest.clearAllMocks();
    jest.useFakeTimers();

    originalEnv = {
      MACHINE_KEY: process.env.MACHINE_KEY,
      DISCOVERY_ONLY: process.env.DISCOVERY_ONLY,
      PRINTER_NAME: process.env.PRINTER_NAME
    };
    process.env.MACHINE_KEY = 'integration-test-machine-key';
    process.env.DISCOVERY_ONLY = 'true';
    delete process.env.PRINTER_NAME;

    mockListeners = new Map();
    mockSocket = {
      id: 'socket-integration-test',
      on: jest.fn((event, handler) => mockListeners.set(event, handler)),
      emit: jest.fn()
    };
    mockExecFile = jest.fn();
    mockAxiosGet = jest.fn();
    mockQueueEnqueue = jest.fn();
    mockJournal = { markerPath: 'integration-test-journal', isCorrupted: false, secret: Buffer.alloc(32, 1), getJob: jest.fn(), recordReceived: jest.fn(), recordDispatchIntent: jest.fn(), recordSpoolerAccepted: jest.fn(), recordCompleted: jest.fn() };
    mockGenerateKeyPair = jest.fn();
    mockJournalConstructor = jest.fn().mockImplementation(() => mockJournal);
    moduleLoadError = null;

    originalProcessListeners = {
      uncaughtException: process.listeners('uncaughtException'),
      unhandledRejection: process.listeners('unhandledRejection')
    };

    jest.doMock('dotenv', () => ({ config: jest.fn() }), { virtual: true });
    jest.doMock('socket.io-client', () => ({
      io: jest.fn(() => mockSocket)
    }), { virtual: true });
    jest.doMock('axios', () => ({
      get: mockAxiosGet,
      default: mockAxiosGet
    }), { virtual: true });
    jest.doMock('child_process', () => ({
      exec: jest.fn(),
      execFile: mockExecFile
    }));
    jest.doMock('node-forge', () => ({
      pki: {
        rsa: { generateKeyPair: mockGenerateKeyPair },
        publicKeyToPem: jest.fn(),
        privateKeyToPem: jest.fn()
      }
    }), { virtual: true });
    jest.doMock('../src/journal', () => mockJournalConstructor);
    jest.doMock('../src/printerDeviceQueue', () => ({
      PrinterDeviceQueue: jest.fn().mockImplementation(() => ({
        enqueue: mockQueueEnqueue
      }))
    }));
    jest.doMock('../src/dispatchAuthorization', () => ({
      PrinterDispatchAuthorizer: jest.fn().mockImplementation(() => ({
        authorize: jest.fn(),
        startLeaseRenewal: jest.fn(),
        releaseLease: jest.fn()
      }))
    }));

    const testName = expect.getState().currentTestName || '';
    const pubPath = path.join(__dirname, '..', 'keys', 'public.pem');
    const privPath = path.join(__dirname, '..', 'keys', 'private.pem');
    const freshProvisioningStatePath = path.join(__dirname, '..', 'data', '.fresh_provisioning_in_progress');
    jest.spyOn(fs, 'existsSync').mockImplementation((filePath) => {
      if (filePath === freshProvisioningStatePath) return false;
      if (filePath === pubPath) return !testName.includes('public-missing') && !testName.includes('both-missing');
      if (filePath === privPath) return !testName.includes('private-missing') && !testName.includes('both-missing');
      return true;
    });
    const originalReadFileSync = fs.readFileSync.bind(fs);
    jest.spyOn(fs, 'readFileSync').mockImplementation((filePath, ...args) => {
      if (filePath === path.join(__dirname, '..', 'keys', 'public.pem') ||
          filePath === path.join(__dirname, '..', 'keys', 'private.pem')) {
        if (filePath === pubPath) {
          if (testName.includes('empty-public')) return '';
          if (testName.includes('invalid-pem')) return 'not-a-pem';
          return testKeyPair.publicKey;
        }
        if (filePath === privPath) {
          if (testName.includes('empty-private')) return '';
          return testName.includes('mismatched-pair') ? alternateKeyPair.privateKey : testKeyPair.privateKey;
        }
      }
      return originalReadFileSync(filePath, ...args);
    });

    mockWriteFileSync = jest.spyOn(fs, 'writeFileSync').mockImplementation(() => {});
    mockUnlinkSync = jest.spyOn(fs, 'unlinkSync');

    mockDiscoverWindowsPrinters = jest.fn().mockResolvedValue([{
      windowsPrinterName: 'EPSON L6460 Series',
      driverName: 'EPSON L6460 Series',
      portName: 'USB001',
      connectionType: 'USB',
      printerStatus: 3,
      extendedPrinterStatus: 2,
      detectedErrorState: 0,
      extendedDetectedErrorState: 0,
      workOffline: false
    }]);
    mockStatusFromInventory = jest.fn();
    jest.doMock('../src/windowsPrinterDiscovery', () => ({
      discoverWindowsPrinters: mockDiscoverWindowsPrinters,
      normalizeDiscoveryTimeoutMs: jest.fn(() => 30000)
    }));
    jest.doMock('../src/spooler', () => jest.fn().mockImplementation(() => ({
      checkPrinterStatus: jest.fn(),
      checkPrinterStatusFromInventory: mockStatusFromInventory,
      startPollingJob: jest.fn()
    })));

    try { agent = require('../index'); } catch (error) { moduleLoadError = error; }
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();

    if (originalEnv.MACHINE_KEY === undefined) delete process.env.MACHINE_KEY;
    else process.env.MACHINE_KEY = originalEnv.MACHINE_KEY;
    if (originalEnv.DISCOVERY_ONLY === undefined) delete process.env.DISCOVERY_ONLY;
    else process.env.DISCOVERY_ONLY = originalEnv.DISCOVERY_ONLY;
    if (originalEnv.PRINTER_NAME === undefined) delete process.env.PRINTER_NAME;
    else process.env.PRINTER_NAME = originalEnv.PRINTER_NAME;

    for (const listener of process.listeners('uncaughtException')) {
      if (!originalProcessListeners.uncaughtException.includes(listener)) {
        process.removeListener('uncaughtException', listener);
      }
    }
    for (const listener of process.listeners('unhandledRejection')) {
      if (!originalProcessListeners.unhandledRejection.includes(listener)) {
        process.removeListener('unhandledRejection', listener);
      }
    }
    jest.resetModules();
  });

  function triggerSocketEvent(event, payload) {
    const handler = mockListeners.get(event);
    if (!handler) throw new Error('Socket event handler not registered: ' + event);
    return handler(payload);
  }

  test('connects through the real Socket.IO event registration and refuses physical jobs before queueing or I/O', async () => {
    expect(agent.discoveryModeConfig).toEqual(expect.objectContaining({
      isDiscoveryOnly: true,
      isValid: true
    }));

    // Exercise the actual connect callback installed by index.js.
    triggerSocketEvent('connect');

    expect(mockSocket.emit).toHaveBeenCalledWith('register_public_key', expect.objectContaining({
      publicKey: expect.stringContaining('BEGIN PUBLIC KEY')
    }));
    expect(mockSocket.emit).toHaveBeenCalledWith('printer_agent_hello', expect.any(Object));

    const job = {
      jobId: 'integration_physical_job_001',
      fileUrl: 'https://example.invalid/private-job.pdf',
      printerDeviceId: 'device-test-001',
      windowsPrinterName: 'EPSON L6460 Series'
    };

    // Dispatch through the registered Socket.IO event, not the helper wrapper.
    triggerSocketEvent('physical_print_job', job);
    await Promise.resolve();

    expect(mockSocket.emit).toHaveBeenCalledWith('print_spooler_error', expect.objectContaining({
      jobId: job.jobId,
      printerDeviceId: job.printerDeviceId,
      windowsPrinterName: job.windowsPrinterName,
      error: expect.stringContaining('STRICT DISCOVERY_ONLY')
    }));
    expect(mockQueueEnqueue).not.toHaveBeenCalled();
    expect(mockAxiosGet).not.toHaveBeenCalled();
    expect(mockExecFile).not.toHaveBeenCalled();
    expect(mockJournal.recordReceived).not.toHaveBeenCalled();
    expect(mockJournal.recordDispatchIntent).not.toHaveBeenCalled();
    expect(mockJournal.recordSpoolerAccepted).not.toHaveBeenCalled();
    expect(mockJournal.recordCompleted).not.toHaveBeenCalled();
    expect(mockWriteFileSync).not.toHaveBeenCalled();
    expect(mockUnlinkSync).not.toHaveBeenCalled();
    expect(mockSocket.emit.mock.calls.map(([event]) => event)).not.toContain('print_spooler_success');
    expect(mockSocket.emit.mock.calls.map(([event]) => event)).not.toContain('print_physical_success');
    expect(mockSocket.emit.mock.calls.map(([event]) => event)).not.toContain('print_physical_ambiguous');
  });

  test('defense-in-depth exported processor also refuses a job without download, journal, or spooler side effects', async () => {
    const job = {
      jobId: 'integration_direct_job_002',
      fileUrl: 'https://example.invalid/private-job.pdf'
    };

    await agent.processPhysicalPrintJob(job);

    expect(mockSocket.emit).toHaveBeenCalledWith('print_spooler_error', expect.objectContaining({
      jobId: job.jobId,
      error: expect.stringContaining('STRICT DISCOVERY_ONLY')
    }));
    expect(mockAxiosGet).not.toHaveBeenCalled();
    expect(mockExecFile).not.toHaveBeenCalled();
    expect(mockQueueEnqueue).not.toHaveBeenCalled();
    expect(mockJournal.recordReceived).not.toHaveBeenCalled();
    expect(mockJournal.recordDispatchIntent).not.toHaveBeenCalled();
    expect(mockJournal.recordSpoolerAccepted).not.toHaveBeenCalled();
    expect(mockJournal.recordCompleted).not.toHaveBeenCalled();
    expect(mockWriteFileSync).not.toHaveBeenCalled();
    expect(mockUnlinkSync).not.toHaveBeenCalled();
  });

  test('discovery-only validation skips local printer-driver validation', async () => {
    await expect(agent.validatePrinter()).resolves.toBeUndefined();
    expect(mockExecFile).not.toHaveBeenCalled();
  });

  test('reports every reconciliation job as AMBIGUOUS when the global journal is corrupted', () => {
    mockJournal.isCorrupted = true;
    mockJournal.corruptionReason = 'integration test corruption';

    triggerSocketEvent('reconcile_active_jobs', {
      requestId: 'reconcile-corruption-001',
      jobIds: ['job_corrupt_001', 'job_corrupt_002'],
      jobBindings: {}
    });

    const emittedCalls = mockSocket.emit.mock.calls;
    const ambiguousCalls = emittedCalls.filter(([event]) => event === 'print_physical_ambiguous');

    expect(ambiguousCalls).toHaveLength(2);
    expect(ambiguousCalls.map(([, payload]) => payload.jobId)).toEqual([
      'job_corrupt_001',
      'job_corrupt_002'
    ]);
    expect(ambiguousCalls.every(([, payload]) =>
      payload.requestId === 'reconcile-corruption-001' &&
      payload.reason.includes('integration test corruption')
    )).toBe(true);

    expect(emittedCalls.map(([event]) => event)).not.toContain('job_reconciliation_report');
    expect(mockJournal.getJob).not.toHaveBeenCalled();
  });

  test('Discovery-Only keeps Windows inventory reporting and fleet status telemetry active', async () => {
    triggerSocketEvent('connect');
    triggerSocketEvent('printer_agent_hello_ack', {
      accepted: true,
      supportsMultiPrinter: true,
      protocolVersion: 1,
      machineId: 'machine-discovery-only-test',
      maxPrinters: 10
    });

    await triggerSocketEvent('printer_device_registry', {
      protocolVersion: 1,
      machineId: 'machine-discovery-only-test',
      issuedAt: new Date().toISOString(),
      devices: [{
        id: 'device-epson-test',
        displayName: 'EPSON L6460 Series',
        windowsPrinterName: 'EPSON L6460 Series',
        portName: 'USB001',
        connectionType: 'USB',
        status: 'ACTIVE',
        approvedAt: '2026-01-01T00:00:00.000Z',
        sortOrder: 1
      }]
    });

    expect(mockDiscoverWindowsPrinters).toHaveBeenCalledTimes(1);
    expect(mockSocket.emit).toHaveBeenCalledWith('printer_inventory_report', expect.objectContaining({
      protocolVersion: 1,
      discoveredPrinters: expect.arrayContaining([
        expect.objectContaining({ windowsPrinterName: 'EPSON L6460 Series' })
      ])
    }));
    expect(agent.discoveryModeConfig.isDiscoveryOnly).toBe(true);

    jest.advanceTimersByTime(60000);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(mockDiscoverWindowsPrinters).toHaveBeenCalledTimes(2);
    expect(mockStatusFromInventory).toHaveBeenCalledWith(
      mockSocket,
      expect.objectContaining({ windowsPrinterName: 'EPSON L6460 Series' })
    );
    expect(mockQueueEnqueue).not.toHaveBeenCalled();
    expect(mockAxiosGet).not.toHaveBeenCalled();
    expect(mockExecFile).not.toHaveBeenCalled();
  });


  test.each([
    ['public-missing'],
    ['private-missing'],
    ['both-missing'],
    ['empty-public'],
    ['empty-private'],
    ['invalid-pem'],
    ['mismatched-pair']
  ])('Agent RSA fail-closed: %s', () => {
    expect(moduleLoadError).toBeInstanceOf(Error);
    expect(moduleLoadError.message).toContain('[AGENT_KEYPAIR_');
    expect(mockGenerateKeyPair).not.toHaveBeenCalled();
    expect(mockWriteFileSync).not.toHaveBeenCalled();
    expect(mockJournalConstructor).not.toHaveBeenCalled();
    expect(mockSocket.emit).not.toHaveBeenCalled();
    expect(mockQueueEnqueue).not.toHaveBeenCalled();
    expect(mockAxiosGet).not.toHaveBeenCalled();
    expect(mockExecFile).not.toHaveBeenCalled();
  });
});
