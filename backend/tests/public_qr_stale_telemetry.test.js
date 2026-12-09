const mockPrisma = {
  printerQr: {
    findUnique: jest.fn(),
  },
  machine: {
    findUnique: jest.fn(),
  },
  printPricingProfile: {
    findFirst: jest.fn().mockResolvedValue(null),
    findUnique: jest.fn().mockResolvedValue(null),
  },
};

jest.mock('../src/utils/prisma', () => mockPrisma);
jest.mock('../src/utils/multiPrinterDispatchPolicy', () => ({
  isMultiPrinterDispatchEnabled: () => true,
}));

const { getPublicPrinterQrInfo } = require('../src/services/printerQr.service');

describe('getPublicPrinterQrInfo child-device telemetry readiness', () => {
  const machineId = 'mach-1';
  const deviceId = 'dev-1';
  const publicCode = 'pq_test_public_code_12345';

  function setupQrAndMachine({
    agentLastOnline,
    deviceHealthStatus,
    deviceLastTelemetryAt,
    devicePrinterModel = 'EPSON L6460 Series',
    deviceDriverName = 'EPSON L6460 Series',
    machineStatus = 'ACTIVE',
  }) {
    const device = {
      id: deviceId,
      machineId,
      displayName: 'Epson L6460 Series',
      printerModel: devicePrinterModel,
      driverName: deviceDriverName,
      windowsPrinterName: 'EPSON L6460 Series',
      status: 'ACTIVE',
      approvedAt: new Date('2026-12-01T00:00:00Z'),
      isDefault: true,
      healthStatus: deviceHealthStatus,
      lastTelemetryAt: deviceLastTelemetryAt,
    };

    const machine = {
      id: machineId,
      name: 'S3K Hyderabad Production',
      location: 'Hyderabad, Telangana',
      status: machineStatus,
      printerModel: 'EPSON L6460 Series',
      paymentMode: 'CASH_AT_COUNTER',
      lastOnline: agentLastOnline,
      printerStatuses: [],
      printerDevices: [device],
    };

    mockPrisma.printerQr.findUnique.mockResolvedValue({
      id: 'qr-1',
      publicCode,
      label: 'Epson Counter QR',
      status: 'ACTIVE',
      machineId,
      printerDeviceId: deviceId,
      machine,
      printerDevice: device,
    });

    mockPrisma.machine.findUnique.mockResolvedValue(machine);
  }

  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('1. Fresh ONLINE telemetry returns isOnline=true, hardwareStatus=ONLINE, Printer Ready', async () => {
    const now = new Date();
    setupQrAndMachine({
      agentLastOnline: new Date(now.getTime() - 10_000),
      deviceHealthStatus: 'ONLINE',
      deviceLastTelemetryAt: new Date(now.getTime() - 15_000),
    });

    const result = await getPublicPrinterQrInfo(publicCode);
    expect(result.printer.isOnline).toBe(true);
    expect(result.printer.hardwareStatus).toBe('ONLINE');
    expect(result.printer.statusMessage).toBe('Printer Ready');
    expect(result.printer.agentOnline).toBe(true);
  });

  test('2. Stale ONLINE telemetry (>180s) fails closed to UNKNOWN / Printer Status Unavailable', async () => {
    const now = new Date();
    setupQrAndMachine({
      agentLastOnline: new Date(now.getTime() - 10_000),
      deviceHealthStatus: 'ONLINE',
      deviceLastTelemetryAt: new Date(now.getTime() - 240_000),
    });

    const result = await getPublicPrinterQrInfo(publicCode);
    expect(result.printer.isOnline).toBe(false);
    expect(result.printer.hardwareStatus).toBe('UNKNOWN');
    expect(result.printer.statusMessage).toBe('Printer Status Unavailable');
    expect(result.printer.agentOnline).toBe(true);
  });

  test('3. Agent offline with previously ONLINE device returns AGENT_OFFLINE', async () => {
    const now = new Date();
    setupQrAndMachine({
      agentLastOnline: new Date(now.getTime() - 120_000),
      deviceHealthStatus: 'ONLINE',
      deviceLastTelemetryAt: new Date(now.getTime() - 15_000),
    });

    const result = await getPublicPrinterQrInfo(publicCode);
    expect(result.printer.isOnline).toBe(false);
    expect(result.printer.hardwareStatus).toBe('AGENT_OFFLINE');
    expect(result.printer.statusMessage).toBe('Printer Agent Offline');
    expect(result.printer.agentOnline).toBe(false);
  });

  test('4. Fresh PAPER_OUT telemetry returns PAPER_OUT / Out of Paper', async () => {
    const now = new Date();
    setupQrAndMachine({
      agentLastOnline: new Date(now.getTime() - 10_000),
      deviceHealthStatus: 'PAPER_OUT',
      deviceLastTelemetryAt: new Date(now.getTime() - 15_000),
    });

    const result = await getPublicPrinterQrInfo(publicCode);
    expect(result.printer.isOnline).toBe(false);
    expect(result.printer.hardwareStatus).toBe('PAPER_OUT');
    expect(result.printer.statusMessage).toBe('Out of Paper');
  });

  test('5. Fresh JAMMED telemetry returns JAMMED / Paper Jam', async () => {
    const now = new Date();
    setupQrAndMachine({
      agentLastOnline: new Date(now.getTime() - 10_000),
      deviceHealthStatus: 'JAMMED',
      deviceLastTelemetryAt: new Date(now.getTime() - 15_000),
    });

    const result = await getPublicPrinterQrInfo(publicCode);
    expect(result.printer.isOnline).toBe(false);
    expect(result.printer.hardwareStatus).toBe('JAMMED');
    expect(result.printer.statusMessage).toBe('Paper Jam');
  });

  test('6. Fresh OFFLINE telemetry returns PRINTER_DISCONNECTED / Physical Printer Offline', async () => {
    const now = new Date();
    setupQrAndMachine({
      agentLastOnline: new Date(now.getTime() - 10_000),
      deviceHealthStatus: 'OFFLINE',
      deviceLastTelemetryAt: new Date(now.getTime() - 15_000),
    });

    const result = await getPublicPrinterQrInfo(publicCode);
    expect(result.printer.isOnline).toBe(false);
    expect(result.printer.hardwareStatus).toBe('PRINTER_DISCONNECTED');
    expect(result.printer.statusMessage).toBe('Physical Printer Offline');
  });

  test('7. Fresh ERROR telemetry returns ERROR / Printer Error', async () => {
    const now = new Date();
    setupQrAndMachine({
      agentLastOnline: new Date(now.getTime() - 10_000),
      deviceHealthStatus: 'ERROR',
      deviceLastTelemetryAt: new Date(now.getTime() - 15_000),
    });

    const result = await getPublicPrinterQrInfo(publicCode);
    expect(result.printer.isOnline).toBe(false);
    expect(result.printer.hardwareStatus).toBe('ERROR');
    expect(result.printer.statusMessage).toBe('Printer Error');
  });

  test('9. Device driverName is used before machine-level printerModel fallback', async () => {
    const now = new Date();
    setupQrAndMachine({
      agentLastOnline: new Date(now.getTime() - 10_000),
      deviceHealthStatus: 'ONLINE',
      deviceLastTelemetryAt: new Date(now.getTime() - 15_000),
      devicePrinterModel: null,
      deviceDriverName: 'HP LaserJet Professional M1136 MFP',
    });

    const result = await getPublicPrinterQrInfo(publicCode);
    expect(result.printer.model).toBe('HP LaserJet Professional M1136 MFP');
  });

  test('10. Explicit device printerModel takes precedence over device driverName', async () => {
    const now = new Date();
    setupQrAndMachine({
      agentLastOnline: new Date(now.getTime() - 10_000),
      deviceHealthStatus: 'ONLINE',
      deviceLastTelemetryAt: new Date(now.getTime() - 15_000),
      devicePrinterModel: 'Canon imageCLASS MF3010',
      deviceDriverName: 'Canon Generic Plus UFR II',
    });

    const result = await getPublicPrinterQrInfo(publicCode);
    expect(result.printer.model).toBe('Canon imageCLASS MF3010');
  });
  test('8. Missing telemetry timestamp fails closed to UNKNOWN / Printer Status Unavailable', async () => {
    const now = new Date();
    setupQrAndMachine({
      agentLastOnline: new Date(now.getTime() - 10_000),
      deviceHealthStatus: 'ONLINE',
      deviceLastTelemetryAt: null,
    });

    const result = await getPublicPrinterQrInfo(publicCode);
    expect(result.printer.isOnline).toBe(false);
    expect(result.printer.hardwareStatus).toBe('UNKNOWN');
    expect(result.printer.statusMessage).toBe('Printer Status Unavailable');
  });
});
