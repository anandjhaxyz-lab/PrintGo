const makeMachine = (overrides = {}) => ({
  id: 'machine-1',
  machineKey: 'super-secret-agent-key',
  name: 'Main Shop',
  location: 'Hyderabad',
  status: 'ACTIVE',
  lastOnline: new Date(),
  printerModel: 'Epson L6460',
  connectionType: 'USB',
  paymentMode: 'CASH_AT_COUNTER',
  company: null,
  printerStatuses: [{
    isOnline: true,
    paperStatus: 'OK',
    tonerStatus: 'OK',
    jamStatus: false,
    timestamp: new Date()
  }],
  printerDevices: [],
  printJobs: [],
  ...overrides
});

describe('Machine agent key redaction and guarded activation', () => {
  let prisma;
  let service;

  beforeEach(() => {
    jest.resetModules();
    prisma = {
      machine: {
        findMany: jest.fn(),
        findUnique: jest.fn(),
        update: jest.fn()
      },
      auditLog: {
        create: jest.fn()
      }
    };
    jest.doMock('../src/utils/prisma', () => prisma);
    service = require('../src/modules/machines/machines.service');
  });

  afterEach(() => {
    jest.resetModules();
    jest.clearAllMocks();
  });

  test('redacts machineKey from the Superadmin machine list', async () => {
    prisma.machine.findMany.mockResolvedValue([makeMachine()]);
    const result = await service.getMachines({ role: 'SUPERADMIN' });
    expect(result).toHaveLength(1);
    expect(result[0].machineKey).toBeUndefined();
    expect(result[0].name).toBe('Main Shop');
  });

  test('redacts machineKey from the machine detail service', async () => {
    prisma.machine.findUnique.mockResolvedValue(makeMachine());
    const result = await service.getMachineById('machine-1', { role: 'SUPERADMIN' });
    expect(result.machineKey).toBeUndefined();
    expect(result.id).toBe('machine-1');
  });

  test('does not activate an INACTIVE Machine without a recent Agent heartbeat', async () => {
    prisma.machine.findUnique.mockResolvedValue(makeMachine({
      status: 'INACTIVE',
      lastOnline: new Date(Date.now() - 10 * 60 * 1000),
      printerDevices: [{
        id: 'device-1',
        status: 'ACTIVE',
        approvedAt: new Date(),
        windowsPrinterName: 'EPSON L6460 Series'
      }]
    }));

    await expect(
      service.updateMachineStatus('machine-1', 'ACTIVE', { to: () => ({ emit: jest.fn() }) }, { role: 'SUPERADMIN' })
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(prisma.machine.update).not.toHaveBeenCalled();
  });

  test('does not activate an INACTIVE Machine until a physical Windows queue is approved', async () => {
    prisma.machine.findUnique.mockResolvedValue(makeMachine({
      status: 'INACTIVE',
      lastOnline: new Date(),
      printerDevices: [{
        id: 'device-1',
        status: 'DISCOVERY_REQUIRED',
        approvedAt: null,
        windowsPrinterName: null
      }]
    }));

    await expect(
      service.updateMachineStatus('machine-1', 'ACTIVE', { to: () => ({ emit: jest.fn() }) }, { role: 'SUPERADMIN' })
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(prisma.machine.update).not.toHaveBeenCalled();
  });

  test('activates only after a recent heartbeat and approved exact Windows queue, without returning key', async () => {
    const existing = makeMachine({
      status: 'INACTIVE',
      lastOnline: new Date(Date.now() - 5 * 1000),
      printerDevices: [{
        id: 'device-1',
        status: 'ACTIVE',
        approvedAt: new Date(Date.now() - 10 * 1000),
        windowsPrinterName: 'EPSON L6460 Series'
      }]
    });
    prisma.machine.findUnique.mockResolvedValue(existing);
    prisma.machine.update.mockResolvedValue({ ...existing, status: 'ACTIVE' });

    const result = await service.updateMachineStatus(
      'machine-1',
      'ACTIVE',
      { to: () => ({ emit: jest.fn() }) },
      { role: 'SUPERADMIN' }
    );

    expect(prisma.machine.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'machine-1' },
      data: { status: 'ACTIVE' }
    }));
    expect(result.status).toBe('ACTIVE');
    expect(result.machineKey).toBeUndefined();
  });
});

describe('Admin machine list response redacts Agent credentials', () => {
  test('GET /api/admin/machines never returns machineKey', async () => {
    jest.resetModules();
    const prisma = {
      machine: {
        findMany: jest.fn().mockResolvedValue([makeMachine()])
      }
    };
    jest.doMock('../src/utils/prisma', () => prisma);
    const controller = require('../src/modules/admin/admin.controller');

    const req = {};
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn()
    };
    const next = jest.fn();

    await controller.getAllMachines(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    const payload = res.json.mock.calls[0][0];
    expect(payload.data.machines[0].machineKey).toBeUndefined();
    expect(payload.data.machines[0].name).toBe('Main Shop');
  });
});
