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
    portName: 'USB001',
    connectionType: 'USB',
    status: 'ACTIVE',
    approvedAt: '2026-11-19T00:00:00.000Z',
    sortOrder: 0,
    ...extra
  };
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
        activeDevice('device-2', 'HP LaserJet', { portName: 'IP_192.168.1.25', connectionType: 'Network' })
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

  test('revalidates exact port binding against fresh OS discovery immediately before dispatch', async () => {
    const manager = new PrinterFleetManager({
      discoverPrinters: async () => [discovered('Epson L6460')],
      getDeviceRegistry: async () => [activeDevice('device-1', 'Epson L6460')],
      monitorFactory: () => ({ checkPrinterStatus: jest.fn() })
    });
    await manager.refresh();
    expect(manager.assertCurrentBinding('device-1', [discovered('Epson L6460')])).toEqual(
      expect.objectContaining({ windowsPrinterName: 'Epson L6460', portName: 'USB001', connectionType: 'USB' })
    );
    expect(() => manager.assertCurrentBinding('device-1', [discovered('Epson L6460', 'IP_192.168.1.20')])).toThrow(
      expect.objectContaining({ code: 'PRINTER_PORT_BINDING_MISMATCH' })
    );
  });

  test('fails closed when fresh port metadata or queue discovery is missing', async () => {
    const manager = new PrinterFleetManager({
      discoverPrinters: async () => [discovered('Epson L6460')],
      getDeviceRegistry: async () => [activeDevice('device-1', 'Epson L6460')],
      monitorFactory: () => ({ checkPrinterStatus: jest.fn() })
    });
    await manager.refresh();
    expect(() => manager.assertCurrentBinding('device-1', [])).toThrow(expect.objectContaining({ code: 'CURRENT_QUEUE_NOT_UNIQUE' }));
    expect(() => manager.assertCurrentBinding('device-1', [{ ...discovered('Epson L6460'), portName: null }])).toThrow(
      expect.objectContaining({ code: 'APPROVED_PORT_BINDING_MISSING' })
    );
    expect(() => manager.assertCurrentBinding('device-1', null)).toThrow(expect.objectContaining({ code: 'CURRENT_DISCOVERY_INVALID' }));
  });

  test('blocks dispatch when fresh printer telemetry is not ready', async () => {
    const manager = new PrinterFleetManager({
      discoverPrinters: async () => [discovered('Epson L6460')],
      getDeviceRegistry: async () => [activeDevice('device-1', 'Epson L6460')],
      monitorFactory: () => ({ checkPrinterStatus: jest.fn() })
    });
    await manager.refresh();
    expect(() => manager.assertCurrentBinding('device-1', [discovered('Epson L6460', 'USB001', { workOffline: true })])).toThrow(
      expect.objectContaining({ code: 'PRINTER_OFFLINE' })
    );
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

  test('blocks dispatch when the approved USB port changes to a network port under the same queue name', async () => {
    const manager = new PrinterFleetManager({
      discoverPrinters: async () => [discovered('EPSON L6460 Series', '192.168.1.7')],
      getDeviceRegistry: async () => [activeDevice('device-1', 'EPSON L6460 Series', { portName: 'USB019', connectionType: 'USB' })],
      monitorFactory: () => ({ checkPrinterStatus: jest.fn() })
    });

    const [device] = await manager.refresh();
    expect(device.canPrint).toBe(false);
    expect(device.reason).toBe('PRINTER_PORT_BINDING_MISMATCH');
    expect(manager.getMonitor('device-1')).toBeNull();
    expect(() => manager.resolveForPrint('device-1')).toThrow(
      expect.objectContaining({ code: 'PRINTER_DEVICE_NOT_APPROVED_OR_AVAILABLE' })
    );
  });

  test('blocks dispatch when approved port metadata is missing', async () => {
    const manager = new PrinterFleetManager({
      discoverPrinters: async () => [discovered('Legacy Queue')],
      getDeviceRegistry: async () => [activeDevice('device-legacy', 'Legacy Queue', { portName: null, connectionType: null })],
      monitorFactory: () => ({ checkPrinterStatus: jest.fn() })
    });
    const [device] = await manager.refresh();
    expect(device.canPrint).toBe(false);
    expect(device.reason).toBe('APPROVED_PORT_BINDING_MISSING');
    expect(() => manager.resolveForPrint('device-legacy')).toThrow();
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
        activeDevice('dev-epson', 'EPSON L6460 Series', { portName: '192.168.1.7', connectionType: 'Network' }),
        activeDevice('dev-hp', 'HP LaserJet Professional M1136 MFP', { portName: 'USB011', connectionType: 'USB' }),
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
      portName: 'USB001',
      connectionType: 'USB',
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

  test('uses one fresh inventory query to update all three approved printer monitors', async () => {
    const inventory = [
      discovered('Epson', '192.168.1.7'),
      discovered('HP', 'USB011'),
      discovered('Canon', 'USB001')
    ];
    const monitors = new Map([
      ['device-epson', { checkPrinterStatusFromInventory: jest.fn(), reportStatusQueryError: jest.fn() }],
      ['device-hp', { checkPrinterStatusFromInventory: jest.fn(), reportStatusQueryError: jest.fn() }],
      ['device-canon', { checkPrinterStatusFromInventory: jest.fn(), reportStatusQueryError: jest.fn() }]
    ]);
    const discoverPrinters = jest.fn(async () => inventory);
    const manager = new PrinterFleetManager({
      discoverPrinters,
      getDeviceRegistry: async () => [
        activeDevice('device-epson', 'Epson', { portName: '192.168.1.7', connectionType: 'Network' }),
        activeDevice('device-hp', 'HP', { portName: 'USB011', connectionType: 'USB' }),
        activeDevice('device-canon', 'Canon', { portName: 'USB001', connectionType: 'USB' })
      ],
      monitorFactory: ({ printerDevice }) => monitors.get(printerDevice.id)
    });

    await manager.refresh();
    expect(discoverPrinters).toHaveBeenCalledTimes(1);
    const socket = { emit: jest.fn() };
    expect(manager.checkPrinterStatuses(socket)).toBe(3);
    await manager.statusSweepPromise;

    // One extra discovery, not one subprocess per printer.
    expect(discoverPrinters).toHaveBeenCalledTimes(2);
    expect(monitors.get('device-epson').checkPrinterStatusFromInventory).toHaveBeenCalledWith(socket, inventory[0]);
    expect(monitors.get('device-hp').checkPrinterStatusFromInventory).toHaveBeenCalledWith(socket, inventory[1]);
    expect(monitors.get('device-canon').checkPrinterStatusFromInventory).toHaveBeenCalledWith(socket, inventory[2]);
    for (const monitor of monitors.values()) {
      expect(monitor.reportStatusQueryError).not.toHaveBeenCalled();
    }
  });

  test('prevents overlapping status sweeps and enforces the 60-second interval', async () => {
    jest.useFakeTimers();
    try {
      let resolveSweep;
      const inventory = [discovered('A')];
      const discoverPrinters = jest.fn()
        .mockResolvedValueOnce(inventory)
        .mockImplementationOnce(() => new Promise((resolve) => { resolveSweep = resolve; }))
        .mockResolvedValueOnce(inventory);
      const monitor = {
        checkPrinterStatusFromInventory: jest.fn(),
        reportStatusQueryError: jest.fn()
      };
      const manager = new PrinterFleetManager({
        discoverPrinters,
        getDeviceRegistry: async () => [activeDevice('device-a', 'A')],
        monitorFactory: () => monitor
      });

      await manager.refresh();
      const socket = { emit: jest.fn() };
      expect(manager.checkPrinterStatuses(socket)).toBe(1);
      const firstSweep = manager.statusSweepPromise;
      expect(manager.checkPrinterStatuses(socket)).toBe(0);
      expect(discoverPrinters).toHaveBeenCalledTimes(2);

      resolveSweep(inventory);
      await firstSweep;
      expect(monitor.checkPrinterStatusFromInventory).toHaveBeenCalledTimes(1);

      await jest.advanceTimersByTimeAsync(59999);
      expect(manager.checkPrinterStatuses(socket)).toBe(0);
      await jest.advanceTimersByTimeAsync(1);
      expect(manager.checkPrinterStatuses(socket)).toBe(1);
      await manager.statusSweepPromise;
      expect(discoverPrinters).toHaveBeenCalledTimes(3);
      expect(monitor.checkPrinterStatusFromInventory).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });

  test('does not trust telemetry when an approved printer port binding changes', async () => {
    let discoveryCount = 0;
    const monitor = {
      checkPrinterStatusFromInventory: jest.fn(),
      reportStatusQueryError: jest.fn()
    };
    const manager = new PrinterFleetManager({
      discoverPrinters: async () => {
        discoveryCount += 1;
        return [discoveryCount === 1
          ? discovered('A', 'USB001')
          : discovered('A', 'USB099')];
      },
      getDeviceRegistry: async () => [activeDevice('device-a', 'A', { portName: 'USB001', connectionType: 'USB' })],
      monitorFactory: () => monitor
    });

    await manager.refresh();
    manager.checkPrinterStatuses({ emit: jest.fn() });
    await manager.statusSweepPromise;

    expect(monitor.checkPrinterStatusFromInventory).not.toHaveBeenCalled();
    expect(monitor.reportStatusQueryError).toHaveBeenCalledWith(
      expect.any(Object),
      'Approved Printer Port Binding Changed; Status Not Trusted'
    );
  });

  test('fans out discovery failures as errors instead of stale or per-printer status', async () => {
    let discoveryCount = 0;
    const monitors = [
      { checkPrinterStatusFromInventory: jest.fn(), reportStatusQueryError: jest.fn(), checkPrinterStatus: jest.fn() },
      { checkPrinterStatusFromInventory: jest.fn(), reportStatusQueryError: jest.fn(), checkPrinterStatus: jest.fn() }
    ];
    const manager = new PrinterFleetManager({
      discoverPrinters: async () => {
        discoveryCount += 1;
        if (discoveryCount > 1) throw new Error('simulated discovery timeout');
        return [discovered('A'), discovered('B')];
      },
      getDeviceRegistry: async () => [activeDevice('device-a', 'A'), activeDevice('device-b', 'B')],
      monitorFactory: ({ printerName }) => printerName === 'A' ? monitors[0] : monitors[1]
    });

    await manager.refresh();
    manager.checkPrinterStatuses({ emit: jest.fn() });
    await manager.statusSweepPromise;

    for (const monitor of monitors) {
      expect(monitor.reportStatusQueryError).toHaveBeenCalledWith(
        expect.any(Object),
        'Windows Printer Inventory Unavailable'
      );
      expect(monitor.checkPrinterStatus).not.toHaveBeenCalled();
      expect(monitor.checkPrinterStatusFromInventory).not.toHaveBeenCalled();
    }
  });

  test('drops a status result if a fleet refresh invalidates the in-flight snapshot', async () => {
    let resolveOldSweep;
    let discoveryCount = 0;
    const oldMonitor = {
      checkPrinterStatusFromInventory: jest.fn(),
      reportStatusQueryError: jest.fn()
    };
    const newMonitor = {
      checkPrinterStatusFromInventory: jest.fn(),
      reportStatusQueryError: jest.fn()
    };
    const manager = new PrinterFleetManager({
      discoverPrinters: () => {
        discoveryCount += 1;
        if (discoveryCount === 1) return Promise.resolve([discovered('A')]);
        if (discoveryCount === 2) return new Promise((resolve) => { resolveOldSweep = resolve; });
        return Promise.resolve([discovered('C')]);
      },
      getDeviceRegistry: async () => discoveryCount < 3
        ? [activeDevice('device-a', 'A')]
        : [activeDevice('device-c', 'C')],
      monitorFactory: ({ printerName }) => printerName === 'A' ? oldMonitor : newMonitor
    });

    await manager.refresh();
    manager.checkPrinterStatuses({ emit: jest.fn() });
    const oldSweep = manager.statusSweepPromise;

    await manager.refresh();
    resolveOldSweep([discovered('A')]);
    await oldSweep;

    expect(oldMonitor.checkPrinterStatusFromInventory).not.toHaveBeenCalled();
    expect(oldMonitor.reportStatusQueryError).not.toHaveBeenCalled();
    expect(manager.getMonitor('device-c')).toBe(newMonitor);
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
      activeDevice('dev-epson', 'EPSON L6460 Series', { portName: 'USB001', connectionType: 'USB' }),
      activeDevice('dev-hp', 'HP LaserJet Professional M1136 MFP', { portName: 'DOT4_001', connectionType: 'Unknown' }),
      activeDevice('dev-canon', 'Canon Generic Plus UFR II', { portName: 'WSD-1234', connectionType: 'Network' }),
      activeDevice('dev-uncorroborated', 'Uncorroborated Code 0 Printer', { portName: 'USB002', connectionType: 'USB' }),
      activeDevice('dev-missing-extended', 'Legacy Truncated Printer', { portName: 'USB003', connectionType: 'USB' }),
      activeDevice('dev-offline', 'Offline Epson Queue', { portName: 'USB004', connectionType: 'USB' }),
      activeDevice('dev-jammed', 'Jammed HP Queue', { portName: 'DOT4_002', connectionType: 'Unknown' }),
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
});
