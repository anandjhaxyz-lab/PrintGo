'use strict';

describe('Dispatch lease renewal integration safety', () => {
  const path = require('path');
  const fs = require('fs');
  const os = require('os');

  let listeners;
  let socket;
  let agent;
  let journalEntry;
  let mockAxios;
  let mockPrint;
  let mockDiscover;
  let mockAuthorize;
  let mockStartRenewal;
  let mockStopRenewal;
  let mockGetRenewalStatus;
  let mockReleaseLease;
  let mockRecordSpoolerAccepted;
  let mockWriteFile;
  let mockUnlink;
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

    process.env.MACHINE_KEY = 'dispatch-lease-integration-test-key';
    process.env.DISCOVERY_ONLY = 'false';
    delete process.env.PRINTER_NAME;

    listeners = new Map();
    journalEntry = null;

    socket = {
      id: 'dispatch-lease-integration-socket',
      on: jest.fn((event, handler) => listeners.set(event, handler)),
      emit: jest.fn()
    };

    mockAxios = jest.fn().mockResolvedValue({
      data: Buffer.from('%PDF-1.4 integration-test')
    });
    mockAxios.get = jest.fn().mockResolvedValue({ data: { ok: true } });

    mockPrint = jest.fn().mockResolvedValue(undefined);

    mockDiscover = jest.fn().mockResolvedValue([{
      windowsPrinterName: 'EPSON L6460 Series',
      driverName: 'EPSON L6460 Series',
      portName: 'USB001',
      connectionType: 'USB',
      workOffline: false,
      printerStatus: 3,
      extendedPrinterStatus: 2,
      detectedErrorState: 0,
      extendedDetectedErrorState: 0
    }]);

    mockAuthorize = jest.fn().mockResolvedValue({
      requestId: 'lease-integration-001',
      leaseId: 'lease-id-integration-001',
      leaseExpiresAt: new Date(Date.now() + 60000).toISOString()
    });

    mockStopRenewal = jest.fn();
    mockStartRenewal = jest.fn(() => mockStopRenewal);

    mockGetRenewalStatus = jest.fn(() => ({
      active: true,
      renewed: true,
      hadFailure: true,
      invalidated: false,
      lastError: 'RENEWAL_ACK_TIMEOUT'
    }));

    mockReleaseLease = jest.fn();
    mockRecordSpoolerAccepted = jest.fn();

    const journal = {
      markerPath: 'dispatch-lease-integration-marker',
      isCorrupted: false,
      secret: Buffer.alloc(32, 1),
      getJob: jest.fn(() => journalEntry),
      getReplayDisposition: jest.fn(() => 'NEW'),
      recordReceived: jest.fn((jobId, metadata) => {
        journalEntry = {
          jobId,
          state: 'RECEIVED',
          ...metadata
        };
      }),
      recordDispatchIntent: jest.fn((jobId, metadata) => {
        journalEntry = {
          ...journalEntry,
          jobId,
          state: 'DISPATCH_INTENT',
          ...metadata
        };
      }),
      recordSpoolerAccepted: mockRecordSpoolerAccepted,
      recordCompleted: jest.fn()
    };

    originalProcessListeners = {
      uncaughtException: process.listeners('uncaughtException'),
      unhandledRejection: process.listeners('unhandledRejection')
    };

    jest.doMock('dotenv', () => ({ config: jest.fn() }), { virtual: true });
    jest.doMock('socket.io-client', () => ({
      io: jest.fn(() => socket)
    }), { virtual: true });
    jest.doMock('axios', () => mockAxios, { virtual: true });
    jest.doMock('pdf-to-printer', () => ({
      print: mockPrint
    }), { virtual: true });
    jest.doMock('child_process', () => ({
      exec: jest.fn(),
      execFile: jest.fn()
    }));
    jest.doMock('node-forge', () => ({
      pki: {
        rsa: { generateKeyPair: jest.fn() },
        publicKeyToPem: jest.fn(),
        privateKeyToPem: jest.fn()
      }
    }), { virtual: true });

    jest.doMock('../src/journal', () => jest.fn().mockImplementation(() => journal));
    jest.doMock('../src/spooler', () => jest.fn().mockImplementation(() => ({
      checkPrinterStatus: jest.fn(),
      startPollingJob: jest.fn(),
      dispose: jest.fn()
    })));
    jest.doMock('../src/printerDeviceQueue', () => ({
      PrinterDeviceQueue: jest.fn().mockImplementation(() => ({
        enqueue: jest.fn()
      }))
    }));
    jest.doMock('../src/dispatchAuthorization', () => ({
      PrinterDispatchAuthorizer: jest.fn().mockImplementation(() => ({
        authorize: mockAuthorize,
        startLeaseRenewal: mockStartRenewal,
        getLeaseRenewalStatus: mockGetRenewalStatus,
        releaseLease: mockReleaseLease
      }))
    }));
    jest.doMock('../src/windowsPrinterDiscovery', () => ({
      discoverWindowsPrinters: mockDiscover,
      normalizeDiscoveryTimeoutMs: jest.fn(() => 10000)
    }));

    jest.spyOn(os, 'platform').mockReturnValue('win32');

    jest.spyOn(fs, 'existsSync').mockReturnValue(true);
    const originalReadFileSync = fs.readFileSync.bind(fs);
    jest.spyOn(fs, 'readFileSync').mockImplementation((filePath, ...args) => {
      if (
        filePath === path.join(__dirname, '..', 'keys', 'public.pem') ||
        filePath === path.join(__dirname, '..', 'keys', 'private.pem')
      ) {
        return filePath.endsWith('public.pem')
          ? '-----BEGIN PUBLIC KEY-----\nintegration-test-public-key\n-----END PUBLIC KEY-----'
          : '-----BEGIN PRIVATE KEY-----\nintegration-test-private-key\n-----END PRIVATE KEY-----';
      }
      return originalReadFileSync(filePath, ...args);
    });

    mockWriteFile = jest.spyOn(fs, 'writeFileSync').mockImplementation(() => {});
    mockUnlink = jest.spyOn(fs, 'unlinkSync').mockImplementation(() => {});

    agent = require('../index');
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();

    for (const key of Object.keys(originalEnv)) {
      if (originalEnv[key] === undefined) delete process.env[key];
      else process.env[key] = originalEnv[key];
    }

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
    const handler = listeners.get(event);
    if (!handler) throw new Error('Socket event handler not registered: ' + event);
    return handler(payload);
  }

  function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((resolvePromise, rejectPromise) => {
      resolve = resolvePromise;
      reject = rejectPromise;
    });
    return { promise, resolve, reject };
  }

  test('marks driver handoff ambiguous when renewal previously failed, even after a later successful ACK', async () => {
    triggerSocketEvent('connect');

    triggerSocketEvent('printer_agent_hello_ack', {
      accepted: true,
      supportsMultiPrinter: true,
      protocolVersion: 1,
      machineId: 'machine-integration-001',
      maxPrinters: 10
    });

    const job = {
      jobId: 'lease_guard_integration_001',
      fileUrl: 'https://example.invalid/integration-job.pdf',
      originalName: 'integration-job.pdf',
      printerDeviceId: 'device_integration_001',
      windowsPrinterName: 'EPSON L6460 Series',
      settings: {
        copies: 1,
        color: 'color',
        duplex: 'single'
      }
    };

    mockPrint.mockImplementationOnce(async () => {
      journalEntry = null;
    });

    const processing = agent.processPhysicalPrintJob(job);

    const registryRequest = socket.emit.mock.calls.find(
      ([event]) => event === 'printer_device_registry_request'
    );

    expect(registryRequest).toBeDefined();

    await triggerSocketEvent('printer_device_registry', {
      requestId: registryRequest[1].requestId,
      protocolVersion: 1,
      machineId: 'machine-integration-001',
      issuedAt: new Date().toISOString(),
      devices: [{
        id: 'device_integration_001',
        displayName: 'Epson L6460',
        windowsPrinterName: 'EPSON L6460 Series',
        status: 'ACTIVE',
        approvedAt: '2026-01-01T00:00:00.000Z',
        sortOrder: 1
      }]
    });

    await processing;

    expect(mockDiscover).toHaveBeenCalledTimes(1);
    expect(mockAuthorize).toHaveBeenCalledWith({
      jobId: job.jobId,
      printerDeviceId: job.printerDeviceId,
      windowsPrinterName: job.windowsPrinterName
    });
    expect(mockStartRenewal).toHaveBeenCalledTimes(1);

    // The mock driver reports that handoff returned successfully.
    expect(mockPrint).toHaveBeenCalledTimes(1);

    // But the sticky renewal failure must still block spooler acceptance.
    expect(mockGetRenewalStatus).toHaveBeenCalledTimes(1);
    expect(mockStopRenewal).toHaveBeenCalledTimes(1);
    expect(mockReleaseLease).not.toHaveBeenCalled();
    expect(mockRecordSpoolerAccepted).not.toHaveBeenCalled();

    expect(socket.emit).toHaveBeenCalledWith(
      'print_physical_ambiguous',
      expect.objectContaining({
        jobId: job.jobId,
        printerDeviceId: job.printerDeviceId,
        windowsPrinterName: job.windowsPrinterName,
        reason: expect.stringContaining('RENEWAL_ACK_TIMEOUT'),
        wasSeenInQueue: false
      })
    );

    const emittedEvents = socket.emit.mock.calls.map(([event]) => event);
    expect(emittedEvents).not.toContain('print_spooler_success');
    expect(emittedEvents).not.toContain('print_physical_success');
    expect(emittedEvents).not.toContain('print_spooler_error');

    expect(journalEntry).toBeNull();
    expect(mockWriteFile).toHaveBeenCalled();
    expect(mockUnlink).toHaveBeenCalled();
  });

  test('an older registry response that finishes discovery late cannot replace the newer fleet', async () => {
    triggerSocketEvent('connect');
    triggerSocketEvent('printer_agent_hello_ack', {
      accepted: true,
      supportsMultiPrinter: true,
      protocolVersion: 1,
      machineId: 'machine-integration-001',
      maxPrinters: 10
    });

    const oldDiscovery = deferred();
    mockDiscover
      .mockImplementationOnce(() => oldDiscovery.promise)
      .mockResolvedValueOnce([{
        windowsPrinterName: 'New Queue',
        driverName: 'Test Driver',
        portName: 'USB002',
        connectionType: 'USB',
        workOffline: false,
        printerStatus: 3,
        extendedPrinterStatus: 2,
        detectedErrorState: 0,
        extendedDetectedErrorState: 0
      }]);

    const olderResponse = triggerSocketEvent('printer_device_registry', {
      protocolVersion: 1,
      machineId: 'machine-integration-001',
      issuedAt: '2026-12-16T10:00:00.000Z',
      devices: [{
        id: 'old-device',
        displayName: 'Old Queue',
        windowsPrinterName: 'Old Queue',
        status: 'ACTIVE',
        approvedAt: '2026-01-01T00:00:00.000Z',
        sortOrder: 1
      }]
    });

    expect(mockDiscover).toHaveBeenCalledTimes(1);

    await triggerSocketEvent('printer_device_registry', {
      protocolVersion: 1,
      machineId: 'machine-integration-001',
      issuedAt: '2026-12-16T10:01:00.000Z',
      devices: [{
        id: 'new-device',
        displayName: 'New Queue',
        windowsPrinterName: 'New Queue',
        status: 'ACTIVE',
        approvedAt: '2026-01-01T00:00:00.000Z',
        sortOrder: 1
      }]
    });

    oldDiscovery.resolve([{
      windowsPrinterName: 'Old Queue',
      driverName: 'Test Driver',
      portName: 'USB001',
      connectionType: 'USB',
      workOffline: false,
      printerStatus: 3,
      extendedPrinterStatus: 2,
      detectedErrorState: 0,
      extendedDetectedErrorState: 0
    }]);
    await olderResponse;

    expect(agent.getFleetManager().listDevices().map((device) => device.id)).toEqual(['new-device']);
    expect(agent.getFleetManager().getDiscoveredPrinters().map((printer) => printer.windowsPrinterName)).toEqual(['New Queue']);
  });

  test('a registry response that finishes discovery after refresh timeout cannot publish a fleet', async () => {
    triggerSocketEvent('connect');
    triggerSocketEvent('printer_agent_hello_ack', {
      accepted: true,
      supportsMultiPrinter: true,
      protocolVersion: 1,
      machineId: 'machine-integration-001',
      maxPrinters: 10
    });

    const delayedDiscovery = deferred();
    mockDiscover.mockImplementationOnce(() => delayedDiscovery.promise);
    const job = {
      jobId: 'registry-timeout-integration-001',
      fileUrl: 'https://example.invalid/registry-timeout.pdf',
      originalName: 'registry-timeout.pdf',
      printerDeviceId: 'timeout-device',
      windowsPrinterName: 'Timeout Queue',
      settings: { copies: 1, color: 'color', duplex: 'single' }
    };
    const processing = agent.processPhysicalPrintJob(job);
    const registryRequest = socket.emit.mock.calls.find(
      ([event]) => event === 'printer_device_registry_request'
    );
    expect(registryRequest).toBeDefined();

    const pendingResponse = triggerSocketEvent('printer_device_registry', {
      requestId: registryRequest[1].requestId,
      protocolVersion: 1,
      machineId: 'machine-integration-001',
      issuedAt: new Date().toISOString(),
      devices: [{
        id: 'timeout-device',
        displayName: 'Timeout Queue',
        windowsPrinterName: 'Timeout Queue',
        status: 'ACTIVE',
        approvedAt: '2026-01-01T00:00:00.000Z',
        sortOrder: 1
      }]
    });

    expect(mockDiscover).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(15000);
    await processing;

    delayedDiscovery.resolve([{
      windowsPrinterName: 'Timeout Queue',
      driverName: 'Test Driver',
      portName: 'USB004',
      connectionType: 'USB',
      workOffline: false,
      printerStatus: 3,
      extendedPrinterStatus: 2,
      detectedErrorState: 0,
      extendedDetectedErrorState: 0
    }]);
    await pendingResponse;

    expect(agent.getFleetManager()).toBeNull();
    expect(mockPrint).not.toHaveBeenCalled();
    expect(socket.emit).toHaveBeenCalledWith(
      'print_spooler_error',
      expect.objectContaining({ jobId: job.jobId })
    );
  });

  test('a registry discovery response from a disconnected socket cannot publish a fleet', async () => {
    triggerSocketEvent('connect');
    triggerSocketEvent('printer_agent_hello_ack', {
      accepted: true,
      supportsMultiPrinter: true,
      protocolVersion: 1,
      machineId: 'machine-integration-001',
      maxPrinters: 10
    });

    const delayedDiscovery = deferred();
    mockDiscover.mockImplementationOnce(() => delayedDiscovery.promise);
    const pendingResponse = triggerSocketEvent('printer_device_registry', {
      protocolVersion: 1,
      machineId: 'machine-integration-001',
      issuedAt: '2026-12-16T10:02:00.000Z',
      devices: [{
        id: 'late-device',
        displayName: 'Late Queue',
        windowsPrinterName: 'Late Queue',
        status: 'ACTIVE',
        approvedAt: '2026-01-01T00:00:00.000Z',
        sortOrder: 1
      }]
    });

    expect(mockDiscover).toHaveBeenCalledTimes(1);
    triggerSocketEvent('disconnect', 'transport close');
    delayedDiscovery.resolve([{
      windowsPrinterName: 'Late Queue',
      driverName: 'Test Driver',
      portName: 'USB003',
      connectionType: 'USB',
      workOffline: false,
      printerStatus: 3,
      extendedPrinterStatus: 2,
      detectedErrorState: 0,
      extendedDetectedErrorState: 0
    }]);
    await pendingResponse;

    expect(agent.getFleetManager()).toBeNull();
    expect(socket.emit).not.toHaveBeenCalledWith('printer_inventory_report', expect.any(Object));
  });
});
