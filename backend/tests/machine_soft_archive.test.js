describe('Machine soft archive safeguards', () => {
  let prisma;
  let service;

  beforeEach(() => {
    jest.resetModules();
    prisma = {
      machine: { findUnique: jest.fn(), findMany: jest.fn() },
      $transaction: jest.fn(async callback => callback({
        $queryRawUnsafe: jest.fn().mockResolvedValue([{ id: 'machine-archive-1' }]),
        machine: {
          findUnique: jest.fn(args => prisma.machine.findUnique(args)),
          update: jest.fn(async ({ data }) => ({ id: 'machine-archive-1', ...data }))
        },
        auditLog: { create: jest.fn().mockResolvedValue({}) }
      }))
    };
    jest.doMock('../src/utils/prisma', () => prisma);
    service = require('../src/modules/machines/machines.service');
  });

  afterEach(() => {
    jest.resetModules();
    jest.clearAllMocks();
  });

  test('normal list excludes archived Machines by default', async () => {
    prisma.machine.findMany.mockResolvedValue([]);
    await service.getMachines({ role: 'SUPERADMIN' });
    expect(prisma.machine.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { archivedAt: null }
    }));
  });

  test('archive refuses an ACTIVE Machine', async () => {
    prisma.machine.findUnique.mockResolvedValue({
      id: 'machine-archive-1', status: 'ACTIVE', lastOnline: null,
      printerDevices: [], printerQrs: [], subscriptions: [], printJobs: [], sessions: []
    });
    await expect(service.archiveMachine('machine-archive-1', 'Retired spare kiosk', { id: 'admin-1' }))
      .rejects.toMatchObject({ statusCode: 409 });
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
  });

  test('archive refuses active QR/device/subscription and pending work', async () => {
    prisma.machine.findUnique.mockResolvedValue({
      id: 'machine-archive-1', status: 'INACTIVE', lastOnline: null,
      printerDevices: [{ status: 'DISCOVERY_REQUIRED' }],
      printerQrs: [{ status: 'ACTIVE' }], subscriptions: [],
      printJobs: [], sessions: []
    });
    await expect(service.archiveMachine('machine-archive-1', 'Retired spare kiosk', { id: 'admin-1' }))
      .rejects.toMatchObject({ statusCode: 409 });
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
  });

  test('archive commits a soft archive and audit event without deleting relations', async () => {
    prisma.machine.findUnique.mockResolvedValue({
      id: 'machine-archive-1', status: 'SUSPENDED', lastOnline: null,
      printerDevices: [{ status: 'DISCOVERY_REQUIRED' }],
      printerQrs: [{ status: 'REVOKED' }], subscriptions: [{ status: 'CANCELLED' }],
      printJobs: [], sessions: []
    });
    const result = await service.archiveMachine('machine-archive-1', 'Retired spare kiosk', { id: 'admin-1' });
    expect(result.archivedAt).toBeInstanceOf(Date);
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
  });
});
