const mockPrisma = {
  machine: { findUnique: jest.fn() },
  printerDevice: { findUnique: jest.fn() },
  $transaction: jest.fn()
};
jest.mock('../src/utils/prisma', () => mockPrisma);

const controller = require('../src/modules/jobs/jobs.controller');

const REQUIRED_ENV = {
  APP_ENV: 'staging', RENDER: 'true',
  RENDER_SERVICE_ID: 'srv-dbqpapon74is73csbc80',
  RENDER_SERVICE_NAME: 'printgo-backend-staging',
  RENDER_GIT_BRANCH: 'release/phase4-qr-flow-2026-12-08',
  CASHFREE_ENV: 'sandbox', CASHFREE_SANDBOX_TESTING_ENABLED: 'true',
  STAGING_CASHFREE_TEST_JOB_ENABLED: 'true'
};
const originalEnv = { ...process.env };
const machine = { id: 'staging-machine', status: 'ACTIVE' };
const device = {
  id: 'staging-printer', machineId: 'staging-machine', status: 'ACTIVE',
  approvedAt: new Date(), windowsPrinterName: 'Epson L6460'
};
const invoke = async ({ user = { id: 'admin-1', role: 'SUPERADMIN' }, body = { machineId: machine.id, printerDeviceId: device.id } } = {}) => {
  const req = { user, body };
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
  const next = jest.fn();
  await controller.createCashfreeTestJob(req, res, next);
  return { req, res, next };
};

describe('staging Cashfree test-job controller isolation', () => {
  beforeEach(() => {
    Object.assign(process.env, REQUIRED_ENV);
    mockPrisma.machine.findUnique.mockResolvedValue(machine);
    mockPrisma.printerDevice.findUnique.mockResolvedValue(device);
    mockPrisma.$transaction.mockImplementation(async callback => callback({
      document: { create: jest.fn().mockResolvedValue({ id: 'doc-1' }) },
      printJob: { create: jest.fn().mockResolvedValue({ shortId: 'test1234', isTest: true }) }
    }));
    jest.clearAllMocks();
  });
  afterAll(() => {
    for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
    Object.assign(process.env, originalEnv);
  });

  test('rejects when the staging test-job feature flag is not enabled', async () => {
    delete process.env.STAGING_CASHFREE_TEST_JOB_ENABLED;
    const { next } = await invoke();
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 403 }));
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  test('rejects non-SUPERADMIN users before database writes', async () => {
    const { next } = await invoke({ user: { id: 'staff-1', role: 'STAFF' } });
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 403 }));
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  test('rejects extra request fields', async () => {
    const { next } = await invoke({ body: { machineId: machine.id, printerDeviceId: device.id, cost: 999 } });
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400 }));
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  test('rejects unapproved or inactive printer devices', async () => {
    mockPrisma.printerDevice.findUnique.mockResolvedValue({ ...device, approvedAt: null });
    const { next } = await invoke();
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 409 }));
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  test('creates a $1 test-only job bound to the approved printer and immutable queue snapshot', async () => {
    const { res, next } = await invoke();
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(201);
    const tx = mockPrisma.$transaction.mock.calls[0][0];
    const txMock = {
      document: { create: jest.fn().mockResolvedValue({ id: 'doc-1' }) },
      printJob: { create: jest.fn().mockResolvedValue({ shortId: 'test1234', isTest: true }) }
    };
    await tx(txMock);
    expect(txMock.document.create).toHaveBeenCalledWith({ data: expect.objectContaining({ size: 0, pages: 1 }) });
    expect(txMock.printJob.create).toHaveBeenCalledWith({ data: expect.objectContaining({
      cost: 1, isTest: true, machineId: machine.id, printerDeviceId: device.id,
      printerWindowsQueueName: device.windowsPrinterName, paymentMode: 'CASHFREE_ONLINE'
    }), include: expect.any(Object) });
  });
});
