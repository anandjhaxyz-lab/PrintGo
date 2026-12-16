const { PrinterFleetError, PrinterFleetManager } = require('../src/printerFleetManager');
const { parseDiscoveryOutput } = require('../src/windowsPrinterDiscovery');

function discovered(name, portName = 'USB001', overrides = {}) {
  return {
    windowsPrinterName: name,
    driverName: 'Test Driver',
    portName,
    connectionType: portName.startsWith('USB') ? 'USB' : 'Network',
    printerStatus: 3,
    extendedPrinterStatus: 2,
    detectedErrorState: 0,
    extendedDetectedErrorState: 0,
    workOffline: false,
    ...overrides
  };
}

function activeDevice(id, queueName, extra = {}) {
  return {
    id,
    displayName: queueName,
    windowsPrinterName: queueName,
    status: 'ACTIVE',
    approvedAt: '2026-11-19T00:00:00.000Z',
    sortOrder: 0,
    ...extra
  };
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

describe('PrinterFleetManager', () => {
  test('creates one independent monitor per approved and discovered device', async () => {
    const monitorFactory = jest.fn(({ printerName }) => ({
      printerName,
      checkPrinterStatus: jest.fn()
    }));
    const manager = new PrinterFleetManager({
      discoverPrinters: async () => [discovered('Epson L6460'), discovered('HP LaserJet', 'IP_192.168.1.25')],
      getDeviceRegistry: async () => [
        activeDevice('device-1', 'Epson L6460'),
        activeDevice('device-2', 'HP LaserJet')
      ],
      monitorFactory
    });

    const devices = await manager.refresh();

    expect(devices).toHaveLength(2);
    expect(devices.every((device) => device.canPrint)).toBe(true);
    expect(monitorFactory).toHaveBeenCalledTimes(2);
    expect(manager.getMonitor('device-1')).not.toBe(manager.getMonitor('device-2'));
    expect(manager.resolveForPrint('device-2')).toEqual(expect.objectContaining({
      printerDeviceId: 'device-2',
      windowsPrinterName: 'HP LaserJet'
    }));
  });

  test('discovery alone never approves or activates a printer', async () => {
    const monitorFactory = jest.fn(() => ({ checkPrinterStatus: jest.fn() }));
    const manager = new PrinterFleetManager({
      discoverPrinters: async () => [discovered('Unapproved Queue')],
      getDeviceRegistry: async () => [{
        id: 'device-pending',
        windowsPrinterName: 'Unapproved Queue',
        status: 'PENDING_APPROVAL',
        approvedAt: null
      }],
      monitorFactory
    });

    const [device] = await manager.refresh();

    expect(device.availability).toBe('QUEUE_PRESENT');
    expect(device.canPrint).toBe(false);
    expect(device.reason).toBe('ADMIN_APPROVAL_REQUIRED');
    expect(monitorFactory).not.toHaveBeenCalled();
    expect(() => manager.resolveForPrint('device-pending')).toThrow(
      expect.objectContaining({ code: 'PRINTER_DEVICE_NOT_APPROVED_OR_AVAILABLE' })
    );
  });

  test('refuses dispatch when an approved queue has no independent health monitor', async () => {
    const manager = new PrinterFleetManager({
      discoverPrinters: async () => [discovered('Epson L6460')],
      getDeviceRegistry: async () => [activeDevice('device-1', 'Epson L6460')]
    });

    const [device] = await manager.refresh();
    expect(device.canPrint).toBe(false);
    expect(device.reason).toBe('DEVICE_MONITOR_UNAVAILABLE');
    expect(() => manager.resolveForPrint('device-1')).toThrow();
  });

  test('does not route an approved device when its exact queue is absent or renamed', async () => {
    const manager = new PrinterFleetManager({
      discoverPrinters: async () => [discovered('Epson L6460 (Copy 1)')],
      getDeviceRegistry: async () => [activeDevice('device-1', 'Epson L6460')]
    });

    const [device] = await manager.refresh();
    expect(device.canPrint).toBe(false);
    expect(device.reason).toBe('WINDOWS_QUEUE_NOT_PRESENT');
    expect(() => manager.resolveForPrint('device-1')).toThrow();
  });

  test('a missing approval timestamp fails closed even when status says ACTIVE', async () => {
    const manager = new PrinterFleetManager({
      discoverPrinters: async () => [discovered('Epson L6460')],
      getDeviceRegistry: async () => [{
        id: 'device-1',
        windowsPrinterName: 'Epson L6460',
        status: 'ACTIVE',
        approvedAt: null
      }],
      monitorFactory: () => ({ checkPrinterStatus: jest.fn() })
    });

    const [device] = await manager.refresh();
    expect(device.canPrint).toBe(false);
    expect(device.reason).toBe('APPROVAL_EVIDENCE_MISSING');
  });

  test('an unavailable device does not suppress another available device', async () => {
    const manager = new PrinterFleetManager({
      discoverPrinters: async () => [discovered('Online Queue')],
      getDeviceRegistry: async () => [
        activeDevice('device-online', 'Online Queue'),
        activeDevice('device-missing', 'Missing Queue')
      ],
      monitorFactory: ({ printerName }) => ({ printerName, checkPrinterStatus: jest.fn() })
    });

    const devices = await manager.refresh();
    expect(devices.find((device) => device.id === 'device-online').canPrint).toBe(true);
    expect(devices.find((device) => device.id === 'device-missing').canPrint).toBe(false);
    expect(manager.resolveForPrint('device-online').windowsPrinterName).toBe('Online Queue');
  });

  test('blocks dispatch eligibility when printer is marked WorkOffline or has error state', async () => {
    const offlinePrinter = {
      ...discovered('Offline Printer'),
      workOffline: true
    };
    const errorPrinter = {
      ...discovered('Error Printer'),
      detectedErrorState: 4
    };
    const manager = new PrinterFleetManager({
      discoverPrinters: async () => [offlinePrinter, errorPrinter],
      getDeviceRegistry: async () => [
        activeDevice('device-offline', 'Offline Printer'),
        activeDevice('device-error', 'Error Printer')
      ],
      monitorFactory: () => ({ checkPrinterStatus: jest.fn() })
    });

    const devices = await manager.refresh();
    const offlineDev = devices.find((d) => d.id === 'device-offline');
    const errorDev = devices.find((d) => d.id === 'device-error');

    expect(offlineDev.canPrint).toBe(false);
    expect(offlineDev.reason).toBe('PRINTER_OFFLINE');
    expect(errorDev.canPrint).toBe(false);
    expect(errorDev.reason).toBe('PRINTER_ERROR_STATE');
    expect(() => manager.resolveForPrint('device-offline')).toThrow();
    expect(() => manager.resolveForPrint('device-error')).toThrow();
  });

  test('keeps healthy printer with DetectedErrorState 2 (No Error) eligible to print', async () => {
    const healthyPrinter = {
      ...discovered('Healthy Printer'),
      detectedErrorState: 2,
      extendedDetectedErrorState: 2
    };
    const lowPaperPrinter = {
      ...discovered('Low Paper Printer'),
      detectedErrorState: 3
    };
    const lowTonerPrinter = {
      ...discovered('Low Toner Printer'),
      detectedErrorState: 5
    };

    const manager = new PrinterFleetManager({
      discoverPrinters: async () => [healthyPrinter, lowPaperPrinter, lowTonerPrinter],
      getDeviceRegistry: async () => [
        activeDevice('dev-healthy', 'Healthy Printer'),
        activeDevice('dev-low-paper', 'Low Paper Printer'),
        activeDevice('dev-low-toner', 'Low Toner Printer')
      ],
      monitorFactory: () => ({ checkPrinterStatus: jest.fn() })
    });

    const devices = await manager.refresh();
    const devHealthy = devices.find((d) => d.id === 'dev-healthy');
    const devLowPaper = devices.find((d) => d.id === 'dev-low-paper');
    const devLowToner = devices.find((d) => d.id === 'dev-low-toner');

    expect(devHealthy.canPrint).toBe(true);
    expect(devHealthy.reason).toBeNull();

    expect(devLowPaper.canPrint).toBe(true);
    expect(devLowPaper.reason).toBeNull();

    expect(devLowToner.canPrint).toBe(true);
    expect(devLowToner.reason).toBeNull();

    expect(manager.resolveForPrint('dev-healthy')).toBeDefined();
    expect(manager.resolveForPrint('dev-low-paper')).toBeDefined();
    expect(manager.resolveForPrint('dev-low-toner')).toBeDefined();
  });

  test('correctly resolves three real Windows printer payload shapes (Epson, HP, Canon)', async () => {
    const epson = discovered('EPSON L6460 Series', '192.168.1.7');
    const hp = discovered('HP LaserJet Professional M1136 MFP', 'USB011');
    const canon = discovered('Canon Generic Plus UFR II', 'USB001');

    const manager = new PrinterFleetManager({
      discoverPrinters: async () => [epson, hp, canon],
      getDeviceRegistry: async () => [
        activeDevice('dev-epson', 'EPSON L6460 Series'),
        activeDevice('dev-hp', 'HP LaserJet Professional M1136 MFP'),
        activeDevice('dev-canon', 'Canon Generic Plus UFR II')
      ],
      monitorFactory: () => ({ checkPrinterStatus: jest.fn() })
    });

    const devices = await manager.refresh();
    expect(devices).toHaveLength(3);
    expect(devices.every((d) => d.canPrint)).toBe(true);
    expect(devices.every((d) => d.reason === null)).toBe(true);
  });

  test('refuses dispatch eligibility on uncorroborated DetectedErrorState 0 (missing status)', async () => {
    const uncorroboratedPrinter = {
      windowsPrinterName: 'Uncorroborated',
      detectedErrorState: 0
    };

    const manager = new PrinterFleetManager({
      discoverPrinters: async () => [uncorroboratedPrinter],
      getDeviceRegistry: async () => [activeDevice('dev-uncorroborated', 'Uncorroborated')],
      monitorFactory: () => ({ checkPrinterStatus: jest.fn() })
    });

    const [device] = await manager.refresh();
    expect(device.canPrint).toBe(false);
    expect(device.reason).toBe('PRINTER_ERROR_STATE');
    expect(() => manager.resolveForPrint('dev-uncorroborated')).toThrow();
  });

  test('refuses dispatch eligibility when printer is busy (PrinterStatus 4)', async () => {
    const busyPrinter = discovered('Busy Printer', 'USB001', { printerStatus: 4 });

    const manager = new PrinterFleetManager({
      discoverPrinters: async () => [busyPrinter],
      getDeviceRegistry: async () => [activeDevice('dev-busy', 'Busy Printer')],
      monitorFactory: () => ({ checkPrinterStatus: jest.fn() })
    });

    const [device] = await manager.refresh();
    expect(device.canPrint).toBe(false);
    expect(device.reason).toBe('PRINTER_BUSY');
    expect(() => manager.resolveForPrint('dev-busy')).toThrow();
  });

  test('rejects duplicate registered queue bindings and more than ten devices', async () => {
    const duplicateManager = new PrinterFleetManager({
      discoverPrinters: async () => [discovered('Queue A')],
      getDeviceRegistry: async () => [
        activeDevice('device-1', 'Queue A'),
        activeDevice('device-2', 'Queue A')
      ]
    });
    await expect(duplicateManager.refresh()).rejects.toEqual(
      expect.objectContaining({ code: 'DUPLICATE_APPROVED_QUEUE' })
    );

    const oversizedManager = new PrinterFleetManager({
      discoverPrinters: async () => [],
      getDeviceRegistry: async () => Array.from({ length: 11 }, (_, i) => ({
        id: `device-${i}`, status: 'PENDING_APPROVAL', windowsPrinterName: null
      }))
    });
    await expect(oversizedManager.refresh()).rejects.toEqual(
      expect.objectContaining({ code: 'FLEET_LIMIT_EXCEEDED' })
    );
  });

  test('clears old routing and monitor state when a refresh fails', async () => {
    let failDiscovery = false;
    const manager = new PrinterFleetManager({
      discoverPrinters: async () => {
        if (failDiscovery) throw new Error('PowerShell unavailable');
        return [discovered('Epson L6460')];
      },
      getDeviceRegistry: async () => [activeDevice('device-1', 'Epson L6460')],
      monitorFactory: () => ({ checkPrinterStatus: jest.fn() })
    });

    await manager.refresh();
    expect(manager.resolveForPrint('device-1')).toBeDefined();

    failDiscovery = true;
    await expect(manager.refresh()).rejects.toThrow('PowerShell unavailable');
    expect(manager.getMonitor('device-1')).toBeNull();
    expect(() => manager.resolveForPrint('device-1')).toThrow();
  });

  test('checks each monitor independently and returns the number of checks scheduled', async () => {
    const monitorA = { checkPrinterStatus: jest.fn() };
    const monitorB = { checkPrinterStatus: jest.fn() };
    const monitors = [monitorA, monitorB];
    const manager = new PrinterFleetManager({
      discoverPrinters: async () => [discovered('A'), discovered('B', 'IP_10.0.0.2')],
      getDeviceRegistry: async () => [activeDevice('device-a', 'A'), activeDevice('device-b', 'B')],
      monitorFactory: () => monitors.shift()
    });

    await manager.refresh();
    const socket = { emit: jest.fn() };

    jest.useFakeTimers();
    try {
      expect(manager.checkPrinterStatuses(socket)).toBe(2);
      expect(monitorA.checkPrinterStatus).toHaveBeenCalledWith(socket);
      expect(monitorB.checkPrinterStatus).not.toHaveBeenCalled();

      await jest.advanceTimersByTimeAsync(12000);
      expect(monitorB.checkPrinterStatus).toHaveBeenCalledWith(socket);
    } finally {
      jest.useRealTimers();
    }
  });

  test('stagger-schedules three printer checks at 0, 12 and 24 seconds', async () => {
    const monitorA = { checkPrinterStatus: jest.fn() };
    const monitorB = { checkPrinterStatus: jest.fn() };
    const monitorC = { checkPrinterStatus: jest.fn() };
    const monitors = [monitorA, monitorB, monitorC];
    const names = ['Epson', 'HP', 'Canon'];
    const manager = new PrinterFleetManager({
      discoverPrinters: async () => names.map((name) => discovered(name)),
      getDeviceRegistry: async () => names.map((name) => activeDevice(`device-${name}`, name)),
      monitorFactory: () => monitors.shift()
    });

    jest.useFakeTimers();
    try {
      await manager.refresh();
      expect(manager.checkPrinterStatuses({ emit: jest.fn() })).toBe(3);
      expect(monitorA.checkPrinterStatus).toHaveBeenCalledTimes(1);
      expect(monitorB.checkPrinterStatus).not.toHaveBeenCalled();
      expect(monitorC.checkPrinterStatus).not.toHaveBeenCalled();

      await jest.advanceTimersByTimeAsync(11999);
      expect(monitorB.checkPrinterStatus).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1);
      expect(monitorB.checkPrinterStatus).toHaveBeenCalledTimes(1);
      expect(monitorC.checkPrinterStatus).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(12000);
      expect(monitorC.checkPrinterStatus).toHaveBeenCalledTimes(1);
      expect(manager.statusCheckTimers.size).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  test('throttles duplicate sweeps within 40s while permitting 45s poll ticks with up to 5s early timer jitter', async () => {
    const monitor = { checkPrinterStatus: jest.fn() };
    const manager = new PrinterFleetManager({
      discoverPrinters: async () => [discovered('A')],
      getDeviceRegistry: async () => [activeDevice('device-a', 'A')],
      monitorFactory: () => monitor
    });
    jest.useFakeTimers();
    try {
      expect(PrinterFleetManager.STATUS_POLL_INTERVAL_MS).toBe(45000);
      expect(PrinterFleetManager.STATUS_CHECK_INTERVAL_MS).toBe(40000);
      expect(PrinterFleetManager.STATUS_QUERY_STAGGER_MS).toBe(12000);

      await manager.refresh();
      expect(manager.checkPrinterStatuses({ emit: jest.fn() })).toBe(1);
      expect(manager.checkPrinterStatuses({ emit: jest.fn() })).toBe(0);
      expect(monitor.checkPrinterStatus).toHaveBeenCalledTimes(1);

      // Blocked right below the 40s throttle boundary
      await jest.advanceTimersByTimeAsync(39999);
      expect(manager.checkPrinterStatuses({ emit: jest.fn() })).toBe(0);

      // Succeeds once 40s elapsed (covers 45s setInterval firing up to 5s early)
      await jest.advanceTimersByTimeAsync(1);
      expect(manager.checkPrinterStatuses({ emit: jest.fn() })).toBe(1);
      expect(monitor.checkPrinterStatus).toHaveBeenCalledTimes(2);

      // Simulates 15ms early Windows timer firing after a 45s nominal interval (44985ms)
      await jest.advanceTimersByTimeAsync(44985);
      expect(manager.checkPrinterStatuses({ emit: jest.fn() })).toBe(1);
      expect(monitor.checkPrinterStatus).toHaveBeenCalledTimes(3);
    } finally {
      jest.useRealTimers();
    }
  });

  test('keeps continuous 3-printer telemetry intervals strictly below the 90s Admin UI freshness threshold even under timer jitter', async () => {
    const recordedAt = { Epson: [], HP: [], Canon: [] };
    const names = ['Epson', 'HP', 'Canon'];
    const manager = new PrinterFleetManager({
      discoverPrinters: async () => names.map((name) => discovered(name)),
      getDeviceRegistry: async () => names.map((name) => activeDevice(`device-${name}`, name)),
      monitorFactory: ({ printerName }) => ({
        checkPrinterStatus: jest.fn(() => {
          recordedAt[printerName].push(Date.now());
        })
      })
    });

    jest.useFakeTimers();
    try {
      await manager.refresh();
      const socket = { emit: jest.fn() };

      // Initial poll upon connect-time registry sync (t = 0)
      expect(manager.checkPrinterStatuses(socket)).toBe(3);

      // Advance through initial stagger (24s) then simulate early & late Windows 45s ticks
      await jest.advanceTimersByTimeAsync(44950); // Sweep 2 fires 50ms early
      expect(manager.checkPrinterStatuses(socket)).toBe(3);

      await jest.advanceTimersByTimeAsync(45050); // Sweep 3 fires 50ms late
      expect(manager.checkPrinterStatuses(socket)).toBe(3);

      await jest.advanceTimersByTimeAsync(24000); // Allow Sweep 3 staggered checks to finish

      for (const name of names) {
        expect(recordedAt[name]).toHaveLength(3);
        for (let i = 1; i < recordedAt[name].length; i++) {
          const gapMs = recordedAt[name][i] - recordedAt[name][i - 1];
          // Even adding 10s worst-case CIM query timeout must stay < 90000ms
          expect(gapMs + 10000).toBeLessThan(90000);
        }
      }
    } finally {
      jest.useRealTimers();
    }
  });

  test('cancels staggered status checks when fleet refresh invalidates old monitors', async () => {
    jest.useFakeTimers();
    try {
      let monitorSet = [
        { checkPrinterStatus: jest.fn(), dispose: jest.fn() },
        { checkPrinterStatus: jest.fn(), dispose: jest.fn() }
      ];
      const oldMonitorA = monitorSet[0];
      const oldMonitorB = monitorSet[1];
      let queueNames = ['A', 'B'];
      const manager = new PrinterFleetManager({
        discoverPrinters: async () => queueNames.map((name) => discovered(name)),
        getDeviceRegistry: async () => queueNames.map((name) => activeDevice(`device-${name}`, name)),
        monitorFactory: () => monitorSet.shift()
      });

      await manager.refresh();
      const socket = { emit: jest.fn() };
      manager.checkPrinterStatuses(socket);
      expect(oldMonitorA.checkPrinterStatus).toHaveBeenCalledTimes(1);
      expect(oldMonitorB.checkPrinterStatus).not.toHaveBeenCalled();

      queueNames = ['C'];
      monitorSet = [{ checkPrinterStatus: jest.fn() }];
      await manager.refresh();
      expect(oldMonitorA.dispose).toHaveBeenCalledTimes(1);
      expect(oldMonitorB.dispose).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(30000);

      expect(oldMonitorB.checkPrinterStatus).not.toHaveBeenCalled();
      expect(manager.statusCheckTimers.size).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  test('cancels pending status checks even when the replacement fleet refresh fails', async () => {
    jest.useFakeTimers();
    try {
      const oldMonitorA = { checkPrinterStatus: jest.fn() };
      const oldMonitorB = { checkPrinterStatus: jest.fn() };
      let failDiscovery = false;
      const manager = new PrinterFleetManager({
        discoverPrinters: async () => {
          if (failDiscovery) throw new Error('mock refresh failure');
          return [discovered('A'), discovered('B')];
        },
        getDeviceRegistry: async () => [activeDevice('device-a', 'A'), activeDevice('device-b', 'B')],
        monitorFactory: ({ printerName }) => printerName === 'A' ? oldMonitorA : oldMonitorB
      });

      await manager.refresh();
      manager.checkPrinterStatuses({ emit: jest.fn() });
      expect(manager.statusCheckTimers.size).toBe(1);
      failDiscovery = true;
      await expect(manager.refresh()).rejects.toThrow('mock refresh failure');
      expect(manager.statusCheckTimers.size).toBe(0);
      await jest.advanceTimersByTimeAsync(18000);
      expect(oldMonitorB.checkPrinterStatus).not.toHaveBeenCalled();
      expect(manager.monitors.size).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  test('end-to-end integration: chained raw Windows discovery JSON -> normalization -> fleet readiness', async () => {
    // 1. Representative raw Windows CIM JSON payload containing Epson, HP, Canon, and negative edge cases
    const rawWindowsCimJson = JSON.stringify([
      {
        Name: 'EPSON L6460 Series',
        DriverName: 'EPSON L6460 Series',
        PortName: 'USB001',
        PrinterStatus: 3,
        ExtendedPrinterStatus: 2,
        DetectedErrorState: 0,
        ExtendedDetectedErrorState: 0,
        WorkOffline: false
      },
      {
        Name: 'HP LaserJet Professional M1136 MFP',
        DriverName: 'HP LaserJet Professional M1136 MFP',
        PortName: 'DOT4_001',
        PrinterStatus: 3,
        ExtendedPrinterStatus: 2,
        DetectedErrorState: 0,
        ExtendedDetectedErrorState: 0,
        WorkOffline: false
      },
      {
        Name: 'Canon Generic Plus UFR II',
        DriverName: 'Canon Generic Plus UFR II',
        PortName: 'WSD-1234',
        PrinterStatus: 3,
        ExtendedPrinterStatus: 2,
        DetectedErrorState: 0,
        ExtendedDetectedErrorState: 0,
        WorkOffline: false
      },
      {
        // Uncorroborated DetectedErrorState 0 (PrinterStatus missing/null or not 3)
        Name: 'Uncorroborated Code 0 Printer',
        DriverName: 'Generic Driver',
        PortName: 'USB002',
        PrinterStatus: null,
        ExtendedPrinterStatus: 2,
        DetectedErrorState: 0,
        ExtendedDetectedErrorState: 0,
        WorkOffline: false
      },
      {
        // Missing Extended Telemetry
        Name: 'Legacy Truncated Printer',
        DriverName: 'Generic Driver',
        PortName: 'USB003',
        PrinterStatus: 3,
        ExtendedPrinterStatus: null,
        DetectedErrorState: 0,
        ExtendedDetectedErrorState: null,
        WorkOffline: false
      },
      {
        // Offline Printer
        Name: 'Offline Epson Queue',
        DriverName: 'EPSON L6460 Series',
        PortName: 'USB004',
        PrinterStatus: 7,
        ExtendedPrinterStatus: 7,
        DetectedErrorState: 0,
        ExtendedDetectedErrorState: 0,
        WorkOffline: true
      },
      {
        // Genuine Error Printer (Paper Jam = 4)
        Name: 'Jammed HP Queue',
        DriverName: 'HP LaserJet Professional M1136 MFP',
        PortName: 'DOT4_002',
        PrinterStatus: 3,
        ExtendedPrinterStatus: 2,
        DetectedErrorState: 4,
        ExtendedDetectedErrorState: 0,
        WorkOffline: false
      }
    ]);

    // 2 & 3. Parse raw JSON and normalize records via parseDiscoveryOutput
    const parsedDiscoveredPrinters = parseDiscoveryOutput(rawWindowsCimJson);
    expect(parsedDiscoveredPrinters).toHaveLength(7);

    // Verify normalization preserved extended fields
    const epsonRecord = parsedDiscoveredPrinters.find((p) => p.windowsPrinterName === 'EPSON L6460 Series');
    expect(epsonRecord).toMatchObject({
      printerStatus: 3,
      extendedPrinterStatus: 2,
      detectedErrorState: 0,
      extendedDetectedErrorState: 0,
      workOffline: false
    });

    // 4. Feed into PrinterFleetManager
    const monitorFactory = jest.fn(({ printerName }) => ({
      printerName,
      checkPrinterStatus: jest.fn()
    }));

    const registeredDevices = [
      activeDevice('dev-epson', 'EPSON L6460 Series'),
      activeDevice('dev-hp', 'HP LaserJet Professional M1136 MFP'),
      activeDevice('dev-canon', 'Canon Generic Plus UFR II'),
      activeDevice('dev-uncorroborated', 'Uncorroborated Code 0 Printer'),
      activeDevice('dev-missing-extended', 'Legacy Truncated Printer'),
      activeDevice('dev-offline', 'Offline Epson Queue'),
      activeDevice('dev-jammed', 'Jammed HP Queue'),
      activeDevice('dev-unmatched', 'Completely Mismatched Queue Name')
    ];

    const manager = new PrinterFleetManager({
      discoverPrinters: async () => parsedDiscoveredPrinters,
      getDeviceRegistry: async () => registeredDevices,
      monitorFactory
    });

    // 5. Refresh fleet
    const fleetDevices = await manager.refresh();
    expect(fleetDevices).toHaveLength(8);

    // 6. Assert readiness via resolveForPrint and device properties

    // Healthy-idle corroborated telemetry -> canPrint === true
    expect(fleetDevices.find((d) => d.id === 'dev-epson').canPrint).toBe(true);
    expect(fleetDevices.find((d) => d.id === 'dev-hp').canPrint).toBe(true);
    expect(fleetDevices.find((d) => d.id === 'dev-canon').canPrint).toBe(true);

    const resolvedEpson = manager.resolveForPrint('dev-epson');
    expect(resolvedEpson.windowsPrinterName).toBe('EPSON L6460 Series');

    const resolvedHp = manager.resolveForPrint('dev-hp');
    expect(resolvedHp.windowsPrinterName).toBe('HP LaserJet Professional M1136 MFP');

    const resolvedCanon = manager.resolveForPrint('dev-canon');
    expect(resolvedCanon.windowsPrinterName).toBe('Canon Generic Plus UFR II');

    // DetectedErrorState = 0 alone (uncorroborated) -> canPrint === false
    const uncorroboratedDev = fleetDevices.find((d) => d.id === 'dev-uncorroborated');
    expect(uncorroboratedDev.canPrint).toBe(false);
    expect(uncorroboratedDev.reason).toBe('PRINTER_ERROR_STATE');
    expect(() => manager.resolveForPrint('dev-uncorroborated')).toThrow(
      expect.objectContaining({ code: 'PRINTER_DEVICE_NOT_APPROVED_OR_AVAILABLE' })
    );

    // Missing Extended telemetry -> canPrint === false
    const missingExtendedDev = fleetDevices.find((d) => d.id === 'dev-missing-extended');
    expect(missingExtendedDev.canPrint).toBe(false);
    expect(missingExtendedDev.reason).toBe('PRINTER_ERROR_STATE');
    expect(() => manager.resolveForPrint('dev-missing-extended')).toThrow(
      expect.objectContaining({ code: 'PRINTER_DEVICE_NOT_APPROVED_OR_AVAILABLE' })
    );

    // Offline state -> canPrint === false
    const offlineDev = fleetDevices.find((d) => d.id === 'dev-offline');
    expect(offlineDev.canPrint).toBe(false);
    expect(offlineDev.reason).toBe('PRINTER_OFFLINE');
    expect(() => manager.resolveForPrint('dev-offline')).toThrow(
      expect.objectContaining({ code: 'PRINTER_DEVICE_NOT_APPROVED_OR_AVAILABLE' })
    );

    // Genuine error state (Paper Jam) -> canPrint === false
    const jammedDev = fleetDevices.find((d) => d.id === 'dev-jammed');
    expect(jammedDev.canPrint).toBe(false);
    expect(jammedDev.reason).toBe('PRINTER_ERROR_STATE');
    expect(() => manager.resolveForPrint('dev-jammed')).toThrow(
      expect.objectContaining({ code: 'PRINTER_DEVICE_NOT_APPROVED_OR_AVAILABLE' })
    );

    // Mismatched queue name -> does not adopt other printers' readiness
    const unmatchedDev = fleetDevices.find((d) => d.id === 'dev-unmatched');
    expect(unmatchedDev.canPrint).toBe(false);
    expect(unmatchedDev.reason).toBe('WINDOWS_QUEUE_NOT_PRESENT');
    expect(() => manager.resolveForPrint('dev-unmatched')).toThrow(
      expect.objectContaining({ code: 'PRINTER_DEVICE_NOT_APPROVED_OR_AVAILABLE' })
    );
  });

  test('a slow superseded refresh cannot overwrite a newer fleet snapshot', async () => {
    const oldDiscovery = deferred();
    const oldRegistry = deferred();
    let discoveryCalls = 0;
    let registryCalls = 0;
    const monitorFactory = jest.fn(() => ({
      checkPrinterStatus: jest.fn(),
      dispose: jest.fn()
    }));
    const manager = new PrinterFleetManager({
      discoverPrinters: () => (++discoveryCalls === 1
        ? oldDiscovery.promise
        : Promise.resolve([discovered('Newest Queue')])),
      getDeviceRegistry: () => (++registryCalls === 1
        ? oldRegistry.promise
        : Promise.resolve([activeDevice('new-device', 'Newest Queue')])),
      monitorFactory
    });

    const olderRefresh = manager.refresh();
    await Promise.resolve();
    const newestDevices = await manager.refresh();
    expect(newestDevices.map((device) => device.id)).toEqual(['new-device']);

    oldDiscovery.resolve([discovered('Old Queue')]);
    oldRegistry.resolve([activeDevice('old-device', 'Old Queue')]);
    await expect(olderRefresh).rejects.toMatchObject({ code: 'FLEET_REFRESH_SUPERSEDED' });

    expect(manager.listDevices().map((device) => device.id)).toEqual(['new-device']);
    expect(monitorFactory).toHaveBeenCalledTimes(1);
  });

  test('disposing a manager invalidates a refresh that is still awaiting providers', async () => {
    const pendingDiscovery = deferred();
    const pendingRegistry = deferred();
    const manager = new PrinterFleetManager({
      discoverPrinters: () => pendingDiscovery.promise,
      getDeviceRegistry: () => pendingRegistry.promise
    });

    const pendingRefresh = manager.refresh();
    await Promise.resolve();
    manager.dispose();
    pendingDiscovery.resolve([discovered('Late Queue')]);
    pendingRegistry.resolve([activeDevice('late-device', 'Late Queue')]);

    await expect(pendingRefresh).rejects.toMatchObject({ code: 'FLEET_REFRESH_SUPERSEDED' });
    await expect(manager.refresh()).rejects.toMatchObject({ code: 'FLEET_MANAGER_DISPOSED' });
    expect(manager.devices.size).toBe(0);
    expect(manager.monitors.size).toBe(0);
  });

  test('disposes monitors built by a refresh that fails before snapshot publication', async () => {
    const monitor = { checkPrinterStatus: jest.fn(), dispose: jest.fn() };
    const manager = new PrinterFleetManager({
      discoverPrinters: async () => [discovered('Queue A'), discovered('Queue B')],
      getDeviceRegistry: async () => [
        activeDevice('duplicate-device', 'Queue A'),
        activeDevice('duplicate-device', 'Queue B')
      ],
      monitorFactory: () => monitor
    });

    await expect(manager.refresh()).rejects.toMatchObject({ code: 'DUPLICATE_DEVICE_ID' });
    expect(monitor.dispose).toHaveBeenCalledTimes(1);
    expect(manager.monitors.size).toBe(0);
  });

  test('allows an immediate status sweep after a refreshed snapshot', async () => {
    let queueName = 'Queue_A';
    const monitors = [];
    const manager = new PrinterFleetManager({
      discoverPrinters: async () => [discovered(queueName)],
      getDeviceRegistry: async () => [activeDevice(`device-${queueName}`, queueName)],
      monitorFactory: () => {
        const monitor = {
          checkPrinterStatus: jest.fn(),
          dispose: jest.fn()
        };
        monitors.push(monitor);
        return monitor;
      }
    });
    const socket = { emit: jest.fn() };

    await manager.refresh();
    expect(manager.checkPrinterStatuses(socket)).toBe(1);
    expect(monitors[0].checkPrinterStatus).toHaveBeenCalledTimes(1);

    queueName = 'Queue_B';
    await manager.refresh();
    expect(manager.checkPrinterStatuses(socket)).toBe(1);
    expect(monitors[1].checkPrinterStatus).toHaveBeenCalledTimes(1);
  });

  test('disposes a monitor factory result that cannot perform status checks', async () => {
    const invalidMonitor = { dispose: jest.fn() };
    const manager = new PrinterFleetManager({
      discoverPrinters: async () => [discovered('Queue A')],
      getDeviceRegistry: async () => [activeDevice('device-a', 'Queue A')],
      monitorFactory: () => invalidMonitor
    });

    const [device] = await manager.refresh();
    expect(invalidMonitor.dispose).toHaveBeenCalledTimes(1);
    expect(device.canPrint).toBe(false);
    expect(device.reason).toBe('DEVICE_MONITOR_UNAVAILABLE');
    expect(manager.monitors.size).toBe(0);
  });
});
