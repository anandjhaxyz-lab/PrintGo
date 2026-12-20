const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { PDFDocument } = require('pdf-lib');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-for-admin-test-print';

const MACHINE_ID = 'adaf9d75-973f-4504-a316-d97e4831e7e5';
const DEVICE_ID = '66ab43ae-d6fb-4318-a72a-cb29a4d2de5e';
const QUEUE_NAME = 'EPSON L6460 Series';

const mockPrisma = {
  company: { count: jest.fn() },
  user: { count: jest.fn(), findUnique: jest.fn() },
  printJob: { count: jest.fn(), findMany: jest.fn(), findUnique: jest.fn(), updateMany: jest.fn(), update: jest.fn() },
  payment: { aggregate: jest.fn(), findMany: jest.fn() },
  refund: { findMany: jest.fn() },
  invoice: { findMany: jest.fn() },
  machine: { count: jest.fn(), findMany: jest.fn(), findUnique: jest.fn() },
  printerDevice: { findMany: jest.fn() },
  printerStatus: { findMany: jest.fn() },
  printHistory: { create: jest.fn() },
  activityLog: { create: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
  printerDeviceDispatchLease: { findUnique: jest.fn(), upsert: jest.fn() },
  $transaction: jest.fn()
};

jest.mock('../src/utils/prisma', () => mockPrisma);

const adminRoutes = require('../src/modules/admin/admin.routes');
const adminController = require('../src/modules/admin/admin.controller');
const jobsController = require('../src/modules/jobs/jobs.controller');
const adminAnalytics = require('../src/services/adminAnalytics.service');
const {
  buildDiagnosticPdfBuffer,
  createAuditableTestPrintJob
} = require('../src/services/printerDeviceTestPrint.service');
const { authorizePrinterDeviceDispatch } = require('../src/services/printerDeviceJobBinding.service');

function signToken(user) {
  return jwt.sign({ id: user.id, role: user.role }, process.env.JWT_SECRET, { expiresIn: '1h' });
}

function buildTestApp() {
  const app = express();
  app.use(express.json());
  app.set('io', { emit: jest.fn(), to: jest.fn(() => ({ emit: jest.fn() })) });
  app.use('/api/admin', adminRoutes);
  app.use((err, _req, res, _next) => {
    res.status(err.statusCode || 500).json({
      success: false,
      code: err.code || null,
      error: err.message
    });
  });
  return app;
}

function makeInMemoryTxState(overrides = {}) {
  const state = {
    lockOrder: [],
    device: {
      id: DEVICE_ID,
      machineId: MACHINE_ID,
      status: 'ACTIVE',
      approvedAt: new Date('2026-12-01T00:00:00Z'),
      windowsPrinterName: QUEUE_NAME,
      machine: { id: MACHINE_ID, name: 'S3K Hyderabad Production', location: 'Hyderabad', companyId: 'comp-1' },
      ...overrides.device
    },
    lease: overrides.lease || null,
    documents: [],
    printJobs: overrides.printJobs ? [...overrides.printJobs] : [],
    activityLogs: overrides.activityLogs ? [...overrides.activityLogs] : [],
    paymentsCreated: 0,
    invoicesCreated: 0,
    refundsCreated: 0,
    creditNotesCreated: 0
  };

  let lockTail = Promise.resolve();
  const prismaClient = {
    printJob: {
      findUnique: jest.fn(async ({ where }) => (
        state.printJobs.find((j) => j.shortId === where.shortId) || null
      ))
    },
    activityLog: {
      create: jest.fn(async ({ data }) => {
        const entry = { id: `act-${state.activityLogs.length + 1}`, createdAt: new Date(), ...data };
        state.activityLogs.push(entry);
        return entry;
      })
    },
    $transaction: jest.fn(async (cb) => {
      const prev = lockTail;
      let release;
      lockTail = new Promise((r) => { release = r; });
      await prev;
      try {
        const tx = {
          $queryRaw: jest.fn(async (strings, idVal) => {
            const sql = strings.join('?');
            if (sql.includes('"Machine"')) state.lockOrder.push(`Machine:${idVal}`);
            if (sql.includes('"PrinterDevice"')) state.lockOrder.push(`PrinterDevice:${idVal}`);
            return [{ id: idVal }];
          }),
          printerDevice: {
            findUnique: jest.fn(async ({ where, include }) => {
              if (!state.device || where.id !== state.device.id) return null;
              if (include) return { ...state.device };
              return { id: state.device.id, machineId: state.device.machineId };
            })
          },
          printerDeviceDispatchLease: {
            findUnique: jest.fn(async ({ where }) => (
              state.lease && state.lease.printerDeviceId === where.printerDeviceId ? { ...state.lease } : null
            ))
          },
          printJob: {
            findFirst: jest.fn(async ({ where }) => (
              state.printJobs.find((j) => (
                j.printerDeviceId === where.printerDeviceId &&
                (!where.status?.in || where.status.in.includes(j.status)) &&
                (!where.NOT?.shortId || j.shortId !== where.NOT.shortId)
              )) || null
            )),
            findUnique: jest.fn(async ({ where, select }) => {
              const found = state.printJobs.find((j) => j.shortId === where.shortId) || null;
              if (!found) return null;
              return select ? { ...found } : { ...found };
            }),
            create: jest.fn(async ({ data }) => {
              const created = {
                id: `job-uuid-${state.printJobs.length + 1}`,
                createdAt: new Date(),
                updatedAt: new Date(),
                ...data,
                document: state.documents.find((d) => d.id === data.documentId) || null,
                printerDevice: { ...state.device },
                machine: { ...state.device.machine }
              };
              state.printJobs.push(created);
              return created;
            })
          },
          document: {
            create: jest.fn(async ({ data }) => {
              const doc = { id: `doc-${state.documents.length + 1}`, ...data };
              state.documents.push(doc);
              return doc;
            })
          },
          activityLog: {
            findMany: jest.fn(async ({ where }) => state.activityLogs.filter((a) => (
              a.action === where.action &&
              a.machineId === where.machineId &&
              (!where.details?.contains || (a.details || '').includes(where.details.contains))
            ))),
            create: jest.fn(async ({ data }) => {
              const entry = { id: `act-${state.activityLogs.length + 1}`, createdAt: new Date(), ...data };
              state.activityLogs.push(entry);
              return entry;
            })
          },
          payment: { create: jest.fn(async () => { state.paymentsCreated += 1; }) },
          invoice: { create: jest.fn(async () => { state.invoicesCreated += 1; }) },
          refund: { create: jest.fn(async () => { state.refundsCreated += 1; }) },
          creditNote: { create: jest.fn(async () => { state.creditNotesCreated += 1; }) }
        };
        return await cb(tx);
      } finally {
        release();
      }
    })
  };

  return { state, prismaClient };
}

describe('Admin Auditable Test-Print Workflow (Option B)', () => {
  const prevReadOnly = process.env.ADMIN_READ_ONLY;
  const prevMultiPrinter = process.env.ENABLE_MULTI_PRINTER_DISPATCH;

  beforeEach(() => {
    jest.clearAllMocks();
    mockPrisma.$transaction.mockImplementation(async (callback) => callback(mockPrisma));
    process.env.ADMIN_READ_ONLY = 'false';
    process.env.ENABLE_MULTI_PRINTER_DISPATCH = 'true';
  });

  afterAll(() => {
    if (prevReadOnly === undefined) delete process.env.ADMIN_READ_ONLY;
    else process.env.ADMIN_READ_ONLY = prevReadOnly;
    if (prevMultiPrinter === undefined) delete process.env.ENABLE_MULTI_PRINTER_DISPATCH;
    else process.env.ENABLE_MULTI_PRINTER_DISPATCH = prevMultiPrinter;
  });

  test('1. Enforces SUPERADMIN-only access and rejects FRANCHISEE, STAFF, and unauthenticated/customer tokens', async () => {
    const app = buildTestApp();

    const noAuth = await request(app)
      .post(`/api/admin/printer-devices/${DEVICE_ID}/test-print`)
      .send({ reason: 'Verify Epson L6460 test print', idempotencyKey: 'key-unauth-1' });
    expect(noAuth.status).toBe(401);

    for (const role of ['FRANCHISEE', 'STAFF', 'CUSTOMER']) {
      const user = { id: `user-${role}`, role, companyId: 'comp-1' };
      mockPrisma.user.findUnique.mockResolvedValueOnce(user);
      const res = await request(app)
        .post(`/api/admin/printer-devices/${DEVICE_ID}/test-print`)
        .set('Authorization', `Bearer ${signToken(user)}`)
        .send({ reason: 'Verify Epson L6460 test print', idempotencyKey: `key-${role}-1` });
      expect(res.status).toBe(403);
    }
  });

  test('2. Enforces readOnlyGuard when ADMIN_READ_ONLY=true', async () => {
    process.env.ADMIN_READ_ONLY = 'true';
    const app = buildTestApp();
    const superadmin = { id: 'super-1', role: 'SUPERADMIN' };
    mockPrisma.user.findUnique.mockResolvedValueOnce(superadmin);

    const res = await request(app)
      .post(`/api/admin/printer-devices/${DEVICE_ID}/test-print`)
      .set('Authorization', `Bearer ${signToken(superadmin)}`)
      .send({ reason: 'Verify Epson L6460 test print', idempotencyKey: 'key-readonly-1' });

    expect(res.status).toBe(403);
  });

  test('3. Enforces strict validation (reason, idempotencyKey, UUID param, rejects extra machineId/queue fields)', async () => {
    const app = buildTestApp();
    const superadmin = { id: 'super-1', role: 'SUPERADMIN' };

    mockPrisma.user.findUnique.mockResolvedValue(superadmin);
    const token = signToken(superadmin);

    const badShortReason = await request(app)
      .post(`/api/admin/printer-devices/${DEVICE_ID}/test-print`)
      .set('Authorization', `Bearer ${token}`)
      .send({ reason: 'short', idempotencyKey: 'valid-key-01' });
    expect(badShortReason.status).toBe(400);

    const badExtraField = await request(app)
      .post(`/api/admin/printer-devices/${DEVICE_ID}/test-print`)
      .set('Authorization', `Bearer ${token}`)
      .send({
        reason: 'Verify Epson L6460 test print',
        idempotencyKey: 'valid-key-02',
        machineId: 'spoofed-machine'
      });
    expect(badExtraField.status).toBe(400);

    const badUuid = await request(app)
      .post('/api/admin/printer-devices/not-a-uuid/test-print')
      .set('Authorization', `Bearer ${token}`)
      .send({ reason: 'Verify Epson L6460 test print', idempotencyKey: 'valid-key-03' });
    expect(badUuid.status).toBe(400);
  });

  test('4. Generates valid 1-page PDF, binds strictly to DB machine/device/queue, sets isTest=true/cost=0/paymentId=null, and creates zero Payment/Invoice', async () => {
    const { state, prismaClient } = makeInMemoryTxState();
    const saveGeneratedPdfBuffer = jest.fn(async (buf, opts) => {
      const parsed = await PDFDocument.load(buf);
      expect(parsed.getPageCount()).toBe(1);
      expect(buf.subarray(0, 5).toString('utf8')).toBe('%PDF-');
      return { filename: `/uploads/${opts.filenamePrefix}.pdf`, size: buf.length, storage: 'local' };
    });
    const deleteFile = jest.fn(async () => true);
    const startPrintingProcess = jest.fn(async () => {});

    const res = await createAuditableTestPrintJob({
      printerDeviceId: DEVICE_ID,
      reason: 'Controlled S3K Epson L6460 diagnostic print',
      idempotencyKey: 's3k-epson-test-001',
      user: { id: 'super-1', role: 'SUPERADMIN' },
      ipAddress: '127.0.0.1',
      prisma: prismaClient,
      storage: { saveGeneratedPdfBuffer, deleteFile },
      queue: { startPrintingProcess }
    });

    expect(state.lockOrder).toEqual([`Machine:${MACHINE_ID}`, `PrinterDevice:${DEVICE_ID}`]);
    expect(res.idempotentReplay).toBe(false);
    expect(res.enqueueFailed).toBe(false);
    expect(res.job).toMatchObject({
      isTest: true,
      cost: 0,
      paymentId: null,
      paymentMode: null,
      customerId: null,
      color: 'bw',
      duplex: 'single',
      copies: 1,
      pagesToPrint: 1,
      pageRangeType: 'all',
      status: 'WAITING',
      machineId: MACHINE_ID,
      printerDeviceId: DEVICE_ID,
      printerWindowsQueueName: QUEUE_NAME
    });
    expect(state.paymentsCreated).toBe(0);
    expect(state.invoicesCreated).toBe(0);
    expect(state.refundsCreated).toBe(0);
    expect(state.creditNotesCreated).toBe(0);
    expect(startPrintingProcess).toHaveBeenCalledTimes(1);
    expect(startPrintingProcess).toHaveBeenCalledWith(res.job.shortId, null);
    expect(state.activityLogs[0].action).toBe('ADMIN_TEST_PRINT_CREATED');
  });

  test('5. Rejects active and unresolved PrinterDeviceDispatchLease and in-flight jobs without force-reconciling', async () => {
    const activeLease = makeInMemoryTxState({
      lease: {
        printerDeviceId: DEVICE_ID,
        requestId: 'req-1',
        jobShortId: 'prev1111',
        expiresAt: new Date(Date.now() + 60000),
        releasedAt: null
      }
    });

    await expect(createAuditableTestPrintJob({
      printerDeviceId: DEVICE_ID,
      reason: 'Controlled S3K Epson L6460 diagnostic print',
      idempotencyKey: 's3k-lease-active-1',
      user: { id: 'super-1', role: 'SUPERADMIN' },
      prisma: activeLease.prismaClient,
      storage: { saveGeneratedPdfBuffer: jest.fn(), deleteFile: jest.fn() },
      queue: { startPrintingProcess: jest.fn() }
    })).rejects.toMatchObject({ statusCode: 409, code: 'DEVICE_DISPATCH_IN_PROGRESS' });

    const unresolvedLease = makeInMemoryTxState({
      lease: {
        printerDeviceId: DEVICE_ID,
        requestId: 'req-2',
        jobShortId: 'f80377ed',
        expiresAt: new Date(Date.now() - 60000),
        releasedAt: null
      },
      printJobs: [{ shortId: 'f80377ed', status: 'PRINTING', printerDeviceId: 'other' }]
    });

    await expect(createAuditableTestPrintJob({
      printerDeviceId: DEVICE_ID,
      reason: 'Controlled S3K Epson L6460 diagnostic print',
      idempotencyKey: 's3k-lease-unresolved-1',
      user: { id: 'super-1', role: 'SUPERADMIN' },
      prisma: unresolvedLease.prismaClient,
      storage: { saveGeneratedPdfBuffer: jest.fn(), deleteFile: jest.fn() },
      queue: { startPrintingProcess: jest.fn() }
    })).rejects.toMatchObject({ statusCode: 409, code: 'DEVICE_UNRESOLVED_DISPATCH_LEASE' });

    const inFlight = makeInMemoryTxState({
      printJobs: [{ shortId: 'wait1111', status: 'WAITING', printerDeviceId: DEVICE_ID }]
    });

    await expect(createAuditableTestPrintJob({
      printerDeviceId: DEVICE_ID,
      reason: 'Controlled S3K Epson L6460 diagnostic print',
      idempotencyKey: 's3k-inflight-1',
      user: { id: 'super-1', role: 'SUPERADMIN' },
      prisma: inFlight.prismaClient,
      storage: { saveGeneratedPdfBuffer: jest.fn(), deleteFile: jest.fn() },
      queue: { startPrintingProcess: jest.fn() }
    })).rejects.toMatchObject({ statusCode: 409, code: 'DEVICE_JOB_IN_FLIGHT' });
  });

  test('6. Serializes concurrent requests and returns original PrintJob on duplicate idempotencyKey', async () => {
    const { state, prismaClient } = makeInMemoryTxState();
    const saveGeneratedPdfBuffer = jest.fn(async (buf, opts) => ({
      filename: `/uploads/${opts.filenamePrefix}.pdf`,
      size: buf.length
    }));
    const startPrintingProcess = jest.fn(async (shortId) => {
      const target = state.printJobs.find((j) => j.shortId === shortId);
      if (target && target.status === 'WAITING') {
        target.status = 'PRINTING';
      }
    });

    const [first, second] = await Promise.all([
      createAuditableTestPrintJob({
        printerDeviceId: DEVICE_ID,
        reason: 'Controlled S3K Epson L6460 diagnostic print',
        idempotencyKey: 's3k-concurrent-key-1',
        user: { id: 'super-1', role: 'SUPERADMIN' },
        prisma: prismaClient,
        storage: { saveGeneratedPdfBuffer, deleteFile: jest.fn() },
        queue: { startPrintingProcess }
      }),
      createAuditableTestPrintJob({
        printerDeviceId: DEVICE_ID,
        reason: 'Controlled S3K Epson L6460 diagnostic print',
        idempotencyKey: 's3k-concurrent-key-1',
        user: { id: 'super-1', role: 'SUPERADMIN' },
        prisma: prismaClient,
        storage: { saveGeneratedPdfBuffer, deleteFile: jest.fn() },
        queue: { startPrintingProcess }
      })
    ]);

    expect(state.printJobs).toHaveLength(1);
    expect(first.job.shortId).toBe(second.job.shortId);
    expect([first.idempotentReplay, second.idempotentReplay].sort()).toEqual([false, true]);
    expect(startPrintingProcess).toHaveBeenCalledWith(first.job.shortId, null);
  });

  test('7. Rejects inactive/unapproved device and disabled multi-printer feature flag', async () => {
    const inactive = makeInMemoryTxState({ device: { status: 'DISABLED' } });
    await expect(createAuditableTestPrintJob({
      printerDeviceId: DEVICE_ID,
      reason: 'Controlled S3K Epson L6460 diagnostic print',
      idempotencyKey: 's3k-disabled-1',
      user: { id: 'super-1', role: 'SUPERADMIN' },
      prisma: inactive.prismaClient,
      storage: { saveGeneratedPdfBuffer: jest.fn(), deleteFile: jest.fn() },
      queue: { startPrintingProcess: jest.fn() }
    })).rejects.toMatchObject({ statusCode: 409, code: 'PRINTER_DEVICE_UNAVAILABLE' });

    process.env.ENABLE_MULTI_PRINTER_DISPATCH = 'false';
    const disabledFlag = makeInMemoryTxState();
    await expect(createAuditableTestPrintJob({
      printerDeviceId: DEVICE_ID,
      reason: 'Controlled S3K Epson L6460 diagnostic print',
      idempotencyKey: 's3k-flag-off-1',
      user: { id: 'super-1', role: 'SUPERADMIN' },
      prisma: disabledFlag.prismaClient,
      storage: { saveGeneratedPdfBuffer: jest.fn(), deleteFile: jest.fn() },
      queue: { startPrintingProcess: jest.fn() }
    })).rejects.toMatchObject({ statusCode: 403, code: 'DISPATCH_FEATURE_DISABLED' });
  });

  test('8. Cleans up stored file on DB rollback and preserves recoverable WAITING job on enqueue failure', async () => {
    const deleteFile = jest.fn(async () => true);
    const failingPrisma = {
      $transaction: jest.fn(async (cb) => {
        const { prismaClient } = makeInMemoryTxState();
        return prismaClient.$transaction(async (tx) => {
          tx.printJob.create = jest.fn(async () => {
            throw new Error('Simulated DB write failure');
          });
          return cb(tx);
        });
      })
    };

    await expect(createAuditableTestPrintJob({
      printerDeviceId: DEVICE_ID,
      reason: 'Controlled S3K Epson L6460 diagnostic print',
      idempotencyKey: 's3k-rollback-1',
      user: { id: 'super-1', role: 'SUPERADMIN' },
      prisma: failingPrisma,
      storage: {
        saveGeneratedPdfBuffer: jest.fn(async (_b, o) => ({ filename: `/uploads/${o.filenamePrefix}.pdf`, size: 1234 })),
        deleteFile
      },
      queue: { startPrintingProcess: jest.fn() }
    })).rejects.toThrow('Simulated DB write failure');
    expect(deleteFile).toHaveBeenCalledTimes(1);

    const { state, prismaClient } = makeInMemoryTxState();
    const result = await createAuditableTestPrintJob({
      printerDeviceId: DEVICE_ID,
      reason: 'Controlled S3K Epson L6460 diagnostic print',
      idempotencyKey: 's3k-enqueue-fail-1',
      user: { id: 'super-1', role: 'SUPERADMIN' },
      prisma: prismaClient,
      storage: {
        saveGeneratedPdfBuffer: jest.fn(async (_b, o) => ({ filename: `/uploads/${o.filenamePrefix}.pdf`, size: 1234 })),
        deleteFile: jest.fn()
      },
      queue: { startPrintingProcess: jest.fn(async () => { throw new Error('Redis unavailable'); }) }
    });

    expect(result.enqueueFailed).toBe(true);
    expect(result.retryable).toBe(true);
    expect(result.job.status).toBe('WAITING');
    expect(state.activityLogs.some((a) => a.action === 'ADMIN_TEST_PRINT_ENQUEUE_FAILED')).toBe(true);
  });

  test('9. Authorize dispatch succeeds for payment-free isTest=true job in PRINTING state', async () => {
    const emit = jest.fn();
    const tx = {
      $queryRaw: jest.fn(async () => [{ id: DEVICE_ID }]),
      printJob: {
        findUnique: jest.fn(async () => ({
          shortId: 'test8888',
          status: 'PRINTING',
          machineId: MACHINE_ID,
          printerDeviceId: DEVICE_ID,
          printerWindowsQueueName: QUEUE_NAME,
          paymentId: null,
          isTest: true,
          printerDevice: {
            id: DEVICE_ID,
            machineId: MACHINE_ID,
            status: 'ACTIVE',
            approvedAt: new Date('2026-12-01T00:00:00Z'),
            windowsPrinterName: QUEUE_NAME
          }
        }))
      },
      printerDeviceDispatchLease: {
        findUnique: jest.fn(async () => null),
        upsert: jest.fn(async () => ({}))
      }
    };
    const prisma = { $transaction: jest.fn(async (cb) => cb(tx)) };

    const authResult = await authorizePrinterDeviceDispatch({
      socket: { userType: 'printer', machineId: MACHINE_ID, emit },
      prisma,
      request: {
        requestId: 'req-test-8888',
        jobId: 'test8888',
        printerDeviceId: DEVICE_ID,
        windowsPrinterName: QUEUE_NAME
      }
    });

    expect(authResult.accepted).toBe(true);
    expect(emit).toHaveBeenCalledWith('printer_device_dispatch_authorization_result', expect.objectContaining({
      allowed: true,
      jobId: 'test8888',
      printerDeviceId: DEVICE_ID,
      windowsPrinterName: QUEUE_NAME
    }));
  });

  test('10. Commercial analytics, stats, and CSV exports explicitly filter isTest=false', async () => {
    mockPrisma.company.count.mockResolvedValue(1);
    mockPrisma.machine.count.mockResolvedValue(1);
    mockPrisma.user.count.mockResolvedValue(1);
    mockPrisma.printJob.count.mockResolvedValue(42);
    mockPrisma.payment.aggregate.mockResolvedValue({ _sum: { amount: 500 } });
    mockPrisma.machine.findMany.mockResolvedValue([]);
    mockPrisma.printJob.findMany.mockResolvedValue([]);
    mockPrisma.refund.findMany.mockResolvedValue([]);
    mockPrisma.printerStatus.findMany.mockResolvedValue([]);

    const statsRes = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await adminController.getStats({}, statsRes, jest.fn());
    expect(mockPrisma.printJob.count).toHaveBeenCalledWith({ where: { isTest: false } });

    await adminAnalytics.getOverviewStats({ role: 'SUPERADMIN' }, { period: '7d' });
    expect(mockPrisma.printJob.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ isTest: false })
    }));

    mockPrisma.printJob.findMany.mockClear();
    await adminAnalytics.getSalesChartsData({ role: 'SUPERADMIN' }, { period: '7d' });
    expect(mockPrisma.printJob.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ isTest: false })
    }));

    mockPrisma.printJob.findMany.mockClear();
    await adminAnalytics.exportReportCsv({ role: 'SUPERADMIN' }, 'jobs', { period: '7d' });
    expect(mockPrisma.printJob.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ isTest: false })
    }));

    const jobsService = require('../src/modules/jobs/jobs.service');
    const spyAllJobs = jest.spyOn(jobsService, 'getAllJobs').mockResolvedValue({ jobs: [] });
    const csvRes = { header: jest.fn(), attachment: jest.fn(), send: jest.fn() };
    await jobsController.exportJobsCsv({ user: { role: 'SUPERADMIN' } }, csvRes, jest.fn());
    expect(spyAllJobs).toHaveBeenCalledWith({ role: 'SUPERADMIN' }, { limit: 1000, isTest: false });
    spyAllJobs.mockRestore();
  });

  test('11. buildDiagnosticPdfBuffer produces valid 1-page PDF bytes', async () => {
    const buf = await buildDiagnosticPdfBuffer({
      machineId: MACHINE_ID,
      printerDeviceId: DEVICE_ID,
      windowsPrinterName: QUEUE_NAME,
      shortId: 'abcd1234',
      timestampIso: '2026-12-10T05:45:00.000Z'
    });
    const doc = await PDFDocument.load(buf);
    expect(doc.getPageCount()).toBe(1);
  });

  test('12. Enqueue failure followed by same-key retry re-enqueues existing WAITING job without creating duplicates', async () => {
    const { state, prismaClient } = makeInMemoryTxState();
    const saveGeneratedPdfBuffer = jest.fn(async (_b, o) => ({
      filename: `/uploads/${o.filenamePrefix}.pdf`,
      size: 1234
    }));
    const startPrintingProcess = jest.fn()
      .mockRejectedValueOnce(new Error('Redis queue operation timed out after 2500ms'))
      .mockResolvedValueOnce(undefined);

    const first = await createAuditableTestPrintJob({
      printerDeviceId: DEVICE_ID,
      reason: 'Controlled S3K Epson L6460 diagnostic print',
      idempotencyKey: 's3k-retry-recovery-1',
      user: { id: 'super-1', role: 'SUPERADMIN' },
      prisma: prismaClient,
      storage: { saveGeneratedPdfBuffer, deleteFile: jest.fn() },
      queue: { startPrintingProcess }
    });

    expect(first.enqueueFailed).toBe(true);
    expect(first.retryable).toBe(true);
    expect(first.job.status).toBe('WAITING');

    const second = await createAuditableTestPrintJob({
      printerDeviceId: DEVICE_ID,
      reason: 'Controlled S3K Epson L6460 diagnostic print',
      idempotencyKey: 's3k-retry-recovery-1',
      user: { id: 'super-1', role: 'SUPERADMIN' },
      prisma: prismaClient,
      storage: { saveGeneratedPdfBuffer, deleteFile: jest.fn() },
      queue: { startPrintingProcess }
    });

    expect(second.idempotentReplay).toBe(true);
    expect(second.enqueueFailed).toBe(false);
    expect(second.dispatchState).toBe('QUEUED');
    expect(second.job.shortId).toBe(first.job.shortId);
    expect(state.printJobs).toHaveLength(1);
    expect(state.documents).toHaveLength(1);
    expect(saveGeneratedPdfBuffer).toHaveBeenCalledTimes(1);
    expect(state.activityLogs.filter((a) => a.action === 'ADMIN_TEST_PRINT_CREATED')).toHaveLength(1);
    expect(startPrintingProcess).toHaveBeenCalledTimes(2);
    expect(startPrintingProcess).toHaveBeenNthCalledWith(2, first.job.shortId, null);
  });

  test('13. Replay of PRINTING/COMPLETED/FAILED job does not re-enqueue and returns accurate state', async () => {
    for (const status of ['PRINTING', 'COMPLETED', 'FAILED']) {
      const existing = {
        id: `job-${status}`,
        shortId: `st_${status.slice(0, 4)}`,
        status,
        machineId: MACHINE_ID,
        printerDeviceId: DEVICE_ID,
        printerWindowsQueueName: QUEUE_NAME
      };
      const { prismaClient } = makeInMemoryTxState({
        printJobs: [existing],
        activityLogs: [{
          action: 'ADMIN_TEST_PRINT_CREATED',
          machineId: MACHINE_ID,
          details: JSON.stringify({
            idempotencyKey: `key-${status}-1`,
            printerDeviceId: DEVICE_ID,
            shortId: existing.shortId
          })
        }]
      });
      const startPrintingProcess = jest.fn();

      const res = await createAuditableTestPrintJob({
        printerDeviceId: DEVICE_ID,
        reason: 'Controlled S3K Epson L6460 diagnostic print',
        idempotencyKey: `key-${status}-1`,
        user: { id: 'super-1', role: 'SUPERADMIN' },
        prisma: prismaClient,
        storage: { saveGeneratedPdfBuffer: jest.fn(), deleteFile: jest.fn() },
        queue: { startPrintingProcess }
      });

      expect(res.idempotentReplay).toBe(true);
      expect(res.enqueueFailed).toBe(false);
      expect(res.dispatchState).toBe(status);
      expect(startPrintingProcess).not.toHaveBeenCalled();
    }
  });

  test('14. WAITING replay fails closed on changed printer mapping or active/unresolved lease', async () => {
    const baseLog = [{
      action: 'ADMIN_TEST_PRINT_CREATED',
      machineId: MACHINE_ID,
      details: JSON.stringify({
        idempotencyKey: 'key-waiting-guard-1',
        printerDeviceId: DEVICE_ID,
        shortId: 'wait7777'
      })
    }];
    const baseJob = {
      id: 'job-wait7777',
      shortId: 'wait7777',
      status: 'WAITING',
      machineId: MACHINE_ID,
      printerDeviceId: DEVICE_ID,
      printerWindowsQueueName: QUEUE_NAME
    };

    const changedQueue = makeInMemoryTxState({
      device: { windowsPrinterName: 'EPSON L6460 REMAPPED' },
      printJobs: [baseJob],
      activityLogs: baseLog
    });
    const startChanged = jest.fn();
    await expect(createAuditableTestPrintJob({
      printerDeviceId: DEVICE_ID,
      reason: 'Controlled S3K Epson L6460 diagnostic print',
      idempotencyKey: 'key-waiting-guard-1',
      user: { id: 'super-1', role: 'SUPERADMIN' },
      prisma: changedQueue.prismaClient,
      storage: { saveGeneratedPdfBuffer: jest.fn(), deleteFile: jest.fn() },
      queue: { startPrintingProcess: startChanged }
    })).rejects.toMatchObject({ statusCode: 409, code: 'PRINTER_QUEUE_SNAPSHOT_MISMATCH' });
    expect(startChanged).not.toHaveBeenCalled();

    const activeLease = makeInMemoryTxState({
      lease: {
        printerDeviceId: DEVICE_ID,
        requestId: 'req-active',
        jobShortId: 'other999',
        expiresAt: new Date(Date.now() + 60000),
        releasedAt: null
      },
      printJobs: [baseJob],
      activityLogs: baseLog
    });
    const startActive = jest.fn();
    await expect(createAuditableTestPrintJob({
      printerDeviceId: DEVICE_ID,
      reason: 'Controlled S3K Epson L6460 diagnostic print',
      idempotencyKey: 'key-waiting-guard-1',
      user: { id: 'super-1', role: 'SUPERADMIN' },
      prisma: activeLease.prismaClient,
      storage: { saveGeneratedPdfBuffer: jest.fn(), deleteFile: jest.fn() },
      queue: { startPrintingProcess: startActive }
    })).rejects.toMatchObject({ statusCode: 409, code: 'DEVICE_DISPATCH_IN_PROGRESS' });
    expect(startActive).not.toHaveBeenCalled();

    const unresolvedLease = makeInMemoryTxState({
      lease: {
        printerDeviceId: DEVICE_ID,
        requestId: 'req-unres',
        jobShortId: 'f80377ed',
        expiresAt: new Date(Date.now() - 60000),
        releasedAt: null
      },
      printJobs: [
        baseJob,
        { shortId: 'f80377ed', status: 'PRINTING', printerDeviceId: 'other-device' }
      ],
      activityLogs: baseLog
    });
    const startUnresolved = jest.fn();
    await expect(createAuditableTestPrintJob({
      printerDeviceId: DEVICE_ID,
      reason: 'Controlled S3K Epson L6460 diagnostic print',
      idempotencyKey: 'key-waiting-guard-1',
      user: { id: 'super-1', role: 'SUPERADMIN' },
      prisma: unresolvedLease.prismaClient,
      storage: { saveGeneratedPdfBuffer: jest.fn(), deleteFile: jest.fn() },
      queue: { startPrintingProcess: startUnresolved }
    })).rejects.toMatchObject({ statusCode: 409, code: 'DEVICE_UNRESOLVED_DISPATCH_LEASE' });
    expect(startUnresolved).not.toHaveBeenCalled();
  });

  test('15. Real queueService.startPrintingProcess dispatches payment-free test job once and prevents duplicate physical dispatch on replay', async () => {
    const queueService = require('../src/services/queueService');
    const roomEmit = jest.fn();
    const mockIo = { to: jest.fn(() => ({ emit: roomEmit })) };

    let currentStatus = 'WAITING';
    const testJobRecord = {
      id: 'job-real-q-1',
      shortId: 'realq001',
      status: 'WAITING',
      cost: 0,
      isTest: true,
      pricingSnapshot: JSON.stringify({ diagnosticType: 'ADMIN_PRINTER_DEVICE_TEST_PRINT', nonCommercial: true, machineId: MACHINE_ID, printerDeviceId: DEVICE_ID, windowsPrinterName: QUEUE_NAME, idempotencyKey: 'key-realq001' }),
      customerId: null,
      paperSize: 'A4',
      paymentId: null,
      paymentMode: null,
      machineId: MACHINE_ID,
      printerDeviceId: DEVICE_ID,
      printerWindowsQueueName: QUEUE_NAME,
      pagesToPrint: 1,
      color: 'bw',
      duplex: 'single',
      copies: 1,
      pageRangeType: 'all',
      customRange: null,
      encryptedKey: null,
      iv: null,
      document: { originalName: 's3k-test-print-realq001.pdf', filename: '/uploads/test_realq001.pdf' },
      printerDevice: {
        id: DEVICE_ID,
        machineId: MACHINE_ID,
        status: 'ACTIVE',
        approvedAt: new Date('2026-12-01T00:00:00Z'),
        windowsPrinterName: QUEUE_NAME
      },
      payment: null
    };

    mockPrisma.printJob.findUnique.mockImplementation(async () => ({ ...testJobRecord, status: currentStatus }));
    mockPrisma.activityLog.findMany.mockResolvedValue([{ userId: 'super-1', user: { role: 'SUPERADMIN' }, action: 'ADMIN_TEST_PRINT_CREATED', machineId: MACHINE_ID, details: JSON.stringify({ shortId: 'realq001', printJobId: 'job-real-q-1', printerDeviceId: DEVICE_ID, windowsPrinterName: QUEUE_NAME, idempotencyKey: 'key-realq001', reason: 'Controlled S3K Epson L6460 diagnostic print' }) }]);
    mockPrisma.printJob.updateMany.mockImplementation(async ({ where }) => {
      if (where.shortId === 'realq001' && where.status === 'WAITING' && currentStatus === 'WAITING') {
        currentStatus = 'PRINTING';
        return { count: 1 };
      }
      return { count: 0 };
    });

    await queueService.startPrintingProcess('realq001', mockIo);
    await queueService.startPrintingProcess('realq001', mockIo);

    expect(mockIo.to).toHaveBeenCalledWith(`machine_${MACHINE_ID}`);
    const physicalCalls = roomEmit.mock.calls.filter(([eventName]) => eventName === 'physical_print_job');
    expect(physicalCalls).toHaveLength(1);
    expect(roomEmit).toHaveBeenCalledWith('physical_print_job', expect.objectContaining({
      jobId: 'realq001',
      printerDeviceId: DEVICE_ID,
      windowsPrinterName: QUEUE_NAME,
      price: 0
    }));
    const statusCalls = roomEmit.mock.calls.filter(([eventName]) => eventName === 'job_status_changed');
    expect(statusCalls).toHaveLength(3);
    for (const [, payload] of statusCalls) {
      expect(payload).toMatchObject({ shortId: 'realq001', status: 'PRINTING' });
    }
  });

  describe('BullMQ Failed-Job Recovery Hardening (queueService.enqueueTestPrintWithVerification)', () => {
    const queueService = require('../src/services/queueService');

    function makeMockBullQueue(behaviors = {}) {
      const store = new Map(behaviors.initialJobs || []);
      return {
        store,
        getJob: jest.fn(async (jobId) => {
          if (behaviors.onGetJob) return behaviors.onGetJob(jobId, store);
          return store.get(jobId) || null;
        }),
        add: jest.fn(async (_name, data, opts) => {
          if (behaviors.onAdd) return behaviors.onAdd(data, opts, store);
          if (!store.has(opts.jobId)) {
            const jobObj = {
              id: opts.jobId,
              data,
              opts,
              getState: jest.fn(async () => behaviors.addedState || 'waiting')
            };
            store.set(opts.jobId, jobObj);
            return jobObj;
          }
          return store.get(opts.jobId);
        }),
        remove: jest.fn(async () => {
          throw new Error('Must never remove existing BullMQ jobs during recovery');
        })
      };
    }

    afterEach(() => {
      queueService._setQueueForTesting(null, false);
    });

    test('16. Existing BullMQ waiting, active, and completed jobs are detected without calling Queue.add() (completed reports WORKER_COMPLETED, never COMPLETED)', async () => {
      for (const [qState, expectedDispatch] of [['waiting', 'QUEUED'], ['active', 'ACTIVE'], ['completed', 'WORKER_COMPLETED']]) {
        const shortId = `b_${qState.slice(0, 6)}`;
        const jobId = `print_${shortId}`;
        const mockQ = makeMockBullQueue({
          initialJobs: [[jobId, { id: jobId, data: { shortId }, getState: jest.fn(async () => qState) }]]
        });
        queueService._setQueueForTesting(mockQ, true);

        const res = await queueService.enqueueTestPrintWithVerification(shortId);
        expect(mockQ.add).not.toHaveBeenCalled();
        expect(res.dispatchState).toBe(expectedDispatch);
        expect(res.queueState).toBe(qState);
        expect(res.retryable).toBe(false);
      }
    });

    test('17. Existing BullMQ failed job fails closed (409 QUEUE_FAILED), logs ADMIN_TEST_PRINT_RECOVERY_BLOCKED, and never deletes or retries', async () => {
      const existing = {
        id: 'job-fail-1',
        shortId: 'failq001',
        status: 'WAITING',
        machineId: MACHINE_ID,
        printerDeviceId: DEVICE_ID,
        printerWindowsQueueName: QUEUE_NAME
      };
      const { state, prismaClient } = makeInMemoryTxState({
        printJobs: [existing],
        activityLogs: [{
          action: 'ADMIN_TEST_PRINT_CREATED',
          machineId: MACHINE_ID,
          details: JSON.stringify({
            idempotencyKey: 'key-bull-failed-1',
            printerDeviceId: DEVICE_ID,
            shortId: 'failq001'
          })
        }]
      });

      const failedQueueJob = {
        id: 'print_failq001',
        data: { shortId: 'failq001' },
        failedReason: 'Worker crashed during spooler handoff',
        getState: jest.fn(async () => 'failed')
      };
      const mockQ = makeMockBullQueue({
        initialJobs: [['print_failq001', failedQueueJob]]
      });
      queueService._setQueueForTesting(mockQ, true);

      const svcRes = await createAuditableTestPrintJob({
        printerDeviceId: DEVICE_ID,
        reason: 'Controlled S3K Epson L6460 diagnostic print',
        idempotencyKey: 'key-bull-failed-1',
        user: { id: 'super-1', role: 'SUPERADMIN' },
        prisma: prismaClient,
        storage: { saveGeneratedPdfBuffer: jest.fn(), deleteFile: jest.fn() },
        queue: queueService
      });

      expect(mockQ.add).not.toHaveBeenCalled();
      expect(mockQ.remove).not.toHaveBeenCalled();
      expect(svcRes.idempotentReplay).toBe(true);
      expect(svcRes.blockedInQueue).toBe(true);
      expect(svcRes.retryable).toBe(false);
      expect(svcRes.dispatchState).toBe('QUEUE_FAILED');
      expect(svcRes.queueState).toBe('failed');
      expect(state.activityLogs.some((a) => a.action === 'ADMIN_TEST_PRINT_RECOVERY_BLOCKED')).toBe(true);

      // Verify HTTP controller maps blockedInQueue && !retryable -> 409
      const app = buildTestApp();
      const superadmin = { id: 'super-1', role: 'SUPERADMIN' };
      mockPrisma.user.findUnique.mockResolvedValueOnce(superadmin);
      const spy = jest.spyOn(require('../src/services/printerDeviceTestPrint.service'), 'createAuditableTestPrintJob')
        .mockResolvedValueOnce(svcRes);

      const httpRes = await request(app)
        .post(`/api/admin/printer-devices/${DEVICE_ID}/test-print`)
        .set('Authorization', `Bearer ${signToken(superadmin)}`)
        .send({ reason: 'Controlled S3K Epson L6460 diagnostic print', idempotencyKey: 'key-bull-failed-1' });

      expect(httpRes.status).toBe(409);
      expect(httpRes.body.dispatchState).toBe('QUEUE_FAILED');
      expect(httpRes.body.blockedInQueue).toBe(true);
      spy.mockRestore();
    });

    test('18. Missing queue job enqueues with attempts=1 and verifies resulting waiting state', async () => {
      const { state, prismaClient } = makeInMemoryTxState();
      const mockQ = makeMockBullQueue({ addedState: 'waiting' });
      queueService._setQueueForTesting(mockQ, true);

      const res = await createAuditableTestPrintJob({
        printerDeviceId: DEVICE_ID,
        reason: 'Controlled S3K Epson L6460 diagnostic print',
        idempotencyKey: 'key-bull-missing-1',
        user: { id: 'super-1', role: 'SUPERADMIN' },
        prisma: prismaClient,
        storage: {
          saveGeneratedPdfBuffer: jest.fn(async (_b, o) => ({ filename: `/uploads/${o.filenamePrefix}.pdf`, size: 900 })),
          deleteFile: jest.fn()
        },
        queue: queueService
      });

      expect(res.enqueueFailed).toBe(false);
      expect(res.dispatchState).toBe('QUEUED');
      expect(res.queueState).toBe('waiting');
      expect(mockQ.add).toHaveBeenCalledWith('printJob', { shortId: res.job.shortId }, expect.objectContaining({
        jobId: `print_${res.job.shortId}`,
        attempts: 1,
        removeOnComplete: true,
        removeOnFail: false
      }));
      expect(mockQ.getJob).toHaveBeenCalledTimes(2);
      expect(state.printJobs).toHaveLength(1);
    });

    test('19. Redis lookup failure and phantom Queue.add() (missing on post-add lookup) never report QUEUED', async () => {
      const { prismaClient: p1 } = makeInMemoryTxState();
      const failingQ = makeMockBullQueue({
        onGetJob: async () => { throw new Error('ECONNREFUSED 127.0.0.1:6379'); }
      });
      queueService._setQueueForTesting(failingQ, true);

      const resUnavailable = await createAuditableTestPrintJob({
        printerDeviceId: DEVICE_ID,
        reason: 'Controlled S3K Epson L6460 diagnostic print',
        idempotencyKey: 'key-bull-down-1',
        user: { id: 'super-1', role: 'SUPERADMIN' },
        prisma: p1,
        storage: {
          saveGeneratedPdfBuffer: jest.fn(async (_b, o) => ({ filename: `/uploads/${o.filenamePrefix}.pdf`, size: 900 })),
          deleteFile: jest.fn()
        },
        queue: queueService
      });
      expect(resUnavailable.enqueueFailed).toBe(true);
      expect(resUnavailable.retryable).toBe(true);
      expect(resUnavailable.dispatchState).toBe('WAITING');

      const { state: s2, prismaClient: p2 } = makeInMemoryTxState();
      const phantomQ = makeMockBullQueue({
        onGetJob: async () => null,
        onAdd: async (data, opts) => ({ id: opts.jobId, data }) // resolves without storing!
      });
      queueService._setQueueForTesting(phantomQ, true);

      const resPhantom = await createAuditableTestPrintJob({
        printerDeviceId: DEVICE_ID,
        reason: 'Controlled S3K Epson L6460 diagnostic print',
        idempotencyKey: 'key-bull-phantom-1',
        user: { id: 'super-1', role: 'SUPERADMIN' },
        prisma: p2,
        storage: {
          saveGeneratedPdfBuffer: jest.fn(async (_b, o) => ({ filename: `/uploads/${o.filenamePrefix}.pdf`, size: 900 })),
          deleteFile: jest.fn()
        },
        queue: queueService
      });
      expect(resPhantom.enqueueFailed).toBe(true);
      expect(resPhantom.retryable).toBe(true);
      expect(resPhantom.dispatchState).toBe('UNKNOWN');
      expect(s2.activityLogs.some((a) => a.action === 'ADMIN_TEST_PRINT_RECOVERY_BLOCKED')).toBe(true);
    });

    test('20. BullMQ completed + DB WAITING/PRINTING returns RECONCILIATION_REQUIRED (409); BullMQ completed + DB COMPLETED returns COMPLETED (200)', async () => {
      const waitingJob = {
        id: 'job-comp-wait',
        shortId: 'cmpw0001',
        status: 'WAITING',
        machineId: MACHINE_ID,
        printerDeviceId: DEVICE_ID,
        printerWindowsQueueName: QUEUE_NAME
      };
      const { state: sWait, prismaClient: pWait } = makeInMemoryTxState({
        printJobs: [waitingJob],
        activityLogs: [{
          action: 'ADMIN_TEST_PRINT_CREATED',
          machineId: MACHINE_ID,
          details: JSON.stringify({
            idempotencyKey: 'key-comp-wait-1',
            printerDeviceId: DEVICE_ID,
            shortId: 'cmpw0001'
          })
        }]
      });
      const mockQWait = makeMockBullQueue({
        initialJobs: [['print_cmpw0001', { id: 'print_cmpw0001', data: { shortId: 'cmpw0001' }, getState: jest.fn(async () => 'completed') }]]
      });
      queueService._setQueueForTesting(mockQWait, true);

      const resWait = await createAuditableTestPrintJob({
        printerDeviceId: DEVICE_ID,
        reason: 'Controlled S3K Epson L6460 diagnostic print',
        idempotencyKey: 'key-comp-wait-1',
        user: { id: 'super-1', role: 'SUPERADMIN' },
        prisma: pWait,
        storage: { saveGeneratedPdfBuffer: jest.fn(), deleteFile: jest.fn() },
        queue: queueService
      });
      expect(mockQWait.add).not.toHaveBeenCalled();
      expect(resWait.blockedInQueue).toBe(true);
      expect(resWait.retryable).toBe(false);
      expect(resWait.dispatchState).toBe('RECONCILIATION_REQUIRED');
      expect(sWait.activityLogs.some((a) => a.action === 'ADMIN_TEST_PRINT_RECOVERY_BLOCKED')).toBe(true);

      // Verify HTTP 409 mapping for RECONCILIATION_REQUIRED
      const app = buildTestApp();
      const superadmin = { id: 'super-1', role: 'SUPERADMIN' };
      mockPrisma.user.findUnique.mockResolvedValueOnce(superadmin);
      const spy409 = jest.spyOn(require('../src/services/printerDeviceTestPrint.service'), 'createAuditableTestPrintJob')
        .mockResolvedValueOnce(resWait);
      const httpWait = await request(app)
        .post(`/api/admin/printer-devices/${DEVICE_ID}/test-print`)
        .set('Authorization', `Bearer ${signToken(superadmin)}`)
        .send({ reason: 'Controlled S3K Epson L6460 diagnostic print', idempotencyKey: 'key-comp-wait-1' });
      expect(httpWait.status).toBe(409);
      expect(httpWait.body.dispatchState).toBe('RECONCILIATION_REQUIRED');
      spy409.mockRestore();

      // BullMQ completed + DB PRINTING (race where DB moved to PRINTING after tx or via replay) -> never re-dispatches
      const printingJob = { ...waitingJob, shortId: 'cmpp0001', status: 'PRINTING' };
      const { prismaClient: pPrint } = makeInMemoryTxState({
        printJobs: [printingJob],
        activityLogs: [{
          action: 'ADMIN_TEST_PRINT_CREATED',
          machineId: MACHINE_ID,
          details: JSON.stringify({
            idempotencyKey: 'key-comp-print-1',
            printerDeviceId: DEVICE_ID,
            shortId: 'cmpp0001'
          })
        }]
      });
      const resPrint = await createAuditableTestPrintJob({
        printerDeviceId: DEVICE_ID,
        reason: 'Controlled S3K Epson L6460 diagnostic print',
        idempotencyKey: 'key-comp-print-1',
        user: { id: 'super-1', role: 'SUPERADMIN' },
        prisma: pPrint,
        storage: { saveGeneratedPdfBuffer: jest.fn(), deleteFile: jest.fn() },
        queue: queueService
      });
      expect(resPrint.dispatchState).toBe('PRINTING');
      expect(resPrint.enqueueFailed).toBe(false);

      // BullMQ completed + DB COMPLETED -> authoritative COMPLETED (200)
      const completedJob = { ...waitingJob, shortId: 'cmpc0001', status: 'COMPLETED' };
      const { prismaClient: pComp } = makeInMemoryTxState({
        printJobs: [completedJob],
        activityLogs: [{
          action: 'ADMIN_TEST_PRINT_CREATED',
          machineId: MACHINE_ID,
          details: JSON.stringify({
            idempotencyKey: 'key-comp-done-1',
            printerDeviceId: DEVICE_ID,
            shortId: 'cmpc0001'
          })
        }]
      });
      const mockQComp = makeMockBullQueue({
        initialJobs: [['print_cmpc0001', { id: 'print_cmpc0001', data: { shortId: 'cmpc0001' }, getState: jest.fn(async () => 'completed') }]]
      });
      queueService._setQueueForTesting(mockQComp, true);
      const resComp = await createAuditableTestPrintJob({
        printerDeviceId: DEVICE_ID,
        reason: 'Controlled S3K Epson L6460 diagnostic print',
        idempotencyKey: 'key-comp-done-1',
        user: { id: 'super-1', role: 'SUPERADMIN' },
        prisma: pComp,
        storage: { saveGeneratedPdfBuffer: jest.fn(), deleteFile: jest.fn() },
        queue: queueService
      });
      expect(mockQComp.add).not.toHaveBeenCalled();
      expect(resComp.enqueueFailed).toBe(false);
      expect(resComp.dispatchState).toBe('COMPLETED');

      // BullMQ completed + DB FAILED or CANCELLED -> blocked terminal result (409), never HTTP 200 or re-dispatched
      const svc = require('../src/services/printerDeviceTestPrint.service');
      const roomEmit = jest.fn();
      const mockIo = { to: jest.fn(() => ({ emit: roomEmit })) };
      for (const terminalStatus of ['FAILED', 'CANCELLED']) {
        const shortId = `cmp_${terminalStatus.slice(0, 4).toLowerCase()}`;
        const idempKey = `key-comp-${terminalStatus.toLowerCase()}-1`;
        const { state: sTerm, prismaClient: pTerm } = makeInMemoryTxState({
          printJobs: [{ ...waitingJob, id: `job-${shortId}`, shortId, status: 'WAITING' }],
          activityLogs: [{
            action: 'ADMIN_TEST_PRINT_CREATED',
            machineId: MACHINE_ID,
            details: JSON.stringify({
              idempotencyKey: idempKey,
              printerDeviceId: DEVICE_ID,
              shortId
            })
          }]
        });
        pTerm.printJob.findUnique.mockResolvedValueOnce({
          ...waitingJob,
          id: `job-${shortId}`,
          shortId,
          status: terminalStatus
        });
        const mockQTerm = makeMockBullQueue({
          initialJobs: [[`print_${shortId}`, { id: `print_${shortId}`, data: { shortId }, getState: jest.fn(async () => 'completed') }]]
        });
        queueService._setQueueForTesting(mockQTerm, true, mockIo);

        const resTerm = await createAuditableTestPrintJob({
          printerDeviceId: DEVICE_ID,
          reason: 'Controlled S3K Epson L6460 diagnostic print',
          idempotencyKey: idempKey,
          user: superadmin,
          io: mockIo,
          prisma: pTerm,
          storage: { saveGeneratedPdfBuffer: jest.fn(), deleteFile: jest.fn() },
          queue: queueService
        });
        expect(mockQTerm.add).not.toHaveBeenCalled();
        expect(resTerm.enqueueFailed).toBe(true);
        expect(resTerm.blockedInQueue).toBe(true);
        expect(resTerm.retryable).toBe(false);
        expect(resTerm.dispatchState).toBe(terminalStatus);
        expect(resTerm.queueState).toBe('completed');
        expect(resTerm.enqueueError).toBeTruthy();
        expect(sTerm.activityLogs.some((a) => a.action === 'ADMIN_TEST_PRINT_RECOVERY_BLOCKED')).toBe(true);
        expect(sTerm.printJobs).toHaveLength(1);
        expect(sTerm.documents).toHaveLength(0);
        expect(roomEmit).not.toHaveBeenCalled();

        mockPrisma.user.findUnique.mockResolvedValueOnce(superadmin);
        const spyTerm = jest.spyOn(svc, 'createAuditableTestPrintJob').mockResolvedValueOnce(resTerm);
        const httpTerm = await request(app)
          .post(`/api/admin/printer-devices/${DEVICE_ID}/test-print`)
          .set('Authorization', `Bearer ${signToken(superadmin)}`)
          .send({ reason: 'Controlled S3K Epson L6460 diagnostic print', idempotencyKey: idempKey });
        expect(httpTerm.status).toBe(409);
        expect(httpTerm.body.success).toBe(false);
        expect(httpTerm.body.dispatchState).toBe(terminalStatus);
        expect(roomEmit).not.toHaveBeenCalled();
        spyTerm.mockRestore();
      }
    });

    test('21. Redis unavailable fails closed and idempotent replay never emits an Agent event', async () => {
      const { state, prismaClient } = makeInMemoryTxState();
      const roomEmit = jest.fn();
      const mockIo = { to: jest.fn(() => ({ emit: roomEmit })) };
      queueService._setQueueForTesting(null, false, mockIo);
      const input = {
        printerDeviceId: DEVICE_ID, reason: 'Controlled S3K Epson L6460 diagnostic print', idempotencyKey: 'key-inmem-1',
        user: { id: 'super-1', role: 'SUPERADMIN' }, io: mockIo, prisma: prismaClient,
        storage: { saveGeneratedPdfBuffer: jest.fn(async (_b, o) => ({ filename: `/uploads/${o.filenamePrefix}.pdf`, size: 900 })), deleteFile: jest.fn() },
        queue: queueService
      };
      const first = await createAuditableTestPrintJob(input);
      const replay = await createAuditableTestPrintJob(input);
      expect(first).toMatchObject({ enqueueFailed: true, dispatchState: 'WAITING', retryable: true });
      expect(replay.idempotentReplay).toBe(true);
      expect(replay.dispatchState).toBe('WAITING');
      expect(state.printJobs).toHaveLength(1);
      expect(roomEmit).not.toHaveBeenCalled();
    });

        test('22. Redis unavailable returns retryable WAITING and HTTP 202 without handoff', async () => {
      const { prismaClient } = makeInMemoryTxState();
      queueService._setQueueForTesting(null, false);
      const res = await createAuditableTestPrintJob({
        printerDeviceId: DEVICE_ID, reason: 'Controlled S3K Epson L6460 diagnostic print', idempotencyKey: 'key-inmem-fail-1',
        user: { id: 'super-1', role: 'SUPERADMIN' }, prisma: prismaClient,
        storage: { saveGeneratedPdfBuffer: jest.fn(async (_b, o) => ({ filename: `/uploads/${o.filenamePrefix}.pdf`, size: 900 })), deleteFile: jest.fn() }, queue: queueService
      });
      expect(res).toMatchObject({ enqueueFailed: true, retryable: true, dispatchState: 'WAITING' });
      const app = buildTestApp();
      const superadmin = { id: 'super-1', role: 'SUPERADMIN' };
      mockPrisma.user.findUnique.mockResolvedValueOnce(superadmin);
      const spy202 = jest.spyOn(require('../src/services/printerDeviceTestPrint.service'), 'createAuditableTestPrintJob').mockResolvedValueOnce(res);
      const httpRes = await request(app).post(`/api/admin/printer-devices/${DEVICE_ID}/test-print`).set('Authorization', `Bearer ${signToken(superadmin)}`).send({ reason: 'Controlled S3K Epson L6460 diagnostic print', idempotencyKey: 'key-inmem-fail-1' });
      expect(httpRes.status).toBe(202);
      expect(httpRes.body).toMatchObject({ dispatchState: 'WAITING', retryable: true });
      spy202.mockRestore();
    });

        test('23. Concurrent same-key requests with Redis unavailable create one WAITING job and emit nothing', async () => {
      const { state, prismaClient } = makeInMemoryTxState();
      const roomEmit = jest.fn();
      const mockIo = { to: jest.fn(() => ({ emit: roomEmit })) };
      queueService._setQueueForTesting(null, false, mockIo);
      const run = () => createAuditableTestPrintJob({
        printerDeviceId: DEVICE_ID, reason: 'Controlled S3K Epson L6460 diagnostic print', idempotencyKey: 'key-conc-inmem-1',
        user: { id: 'super-1', role: 'SUPERADMIN' }, io: mockIo, prisma: prismaClient,
        storage: { saveGeneratedPdfBuffer: jest.fn(async (_b, o) => ({ filename: `/uploads/${o.filenamePrefix}.pdf`, size: 900 })), deleteFile: jest.fn() }, queue: queueService
      });
      const [r1, r2] = await Promise.all([run(), run()]);
      expect(state.printJobs).toHaveLength(1);
      expect(r1.dispatchState).toBe('WAITING');
      expect(r2.dispatchState).toBe('WAITING');
      expect(r1.retryable).toBe(true);
      expect(r2.retryable).toBe(true);
      expect(roomEmit).not.toHaveBeenCalled();
    });

        test('24. Durable enqueue refuses dispatch when Redis is unavailable', async () => {
      const roomEmit = jest.fn();
      const mockIo = { to: jest.fn(() => ({ emit: roomEmit })) };
      queueService._setQueueForTesting(null, false, mockIo);
      mockPrisma.printJob.findUnique.mockClear();
      mockPrisma.printJob.updateMany.mockClear();
      for (const shortId of ['nojob001', 'nodoc001', 'nomach01', 'badmap01', 'alrdyp01']) {
        const result = await queueService.enqueueTestPrintWithVerification(shortId, mockIo);
        expect(result).toMatchObject({ outcome: 'QUEUE_UNAVAILABLE', dispatchState: 'WAITING', retryable: true });
      }
      expect(mockPrisma.printJob.findUnique).not.toHaveBeenCalled();
      expect(mockPrisma.printJob.updateMany).not.toHaveBeenCalled();
      expect(roomEmit).not.toHaveBeenCalled();
    });

        test('25. HTTP controller returns 409 for in-memory INVALID_JOB/BLOCKED and 201/200 for DISPATCHED_IN_MEMORY + sequential replay', async () => {
      const app = buildTestApp();
      const superadmin = { id: 'super-1', role: 'SUPERADMIN' };
      const token = signToken(superadmin);
      const svc = require('../src/services/printerDeviceTestPrint.service');

      mockPrisma.user.findUnique.mockResolvedValue(superadmin);

      const spyBlocked = jest.spyOn(svc, 'createAuditableTestPrintJob').mockResolvedValueOnce({
        job: { shortId: 'inv0001', status: 'FAILED' },
        idempotentReplay: false,
        enqueueFailed: true,
        blockedInQueue: true,
        retryable: false,
        dispatchState: 'INVALID_JOB',
        queueState: 'in_memory',
        enqueueError: 'MISSING_DOCUMENT'
      });
      const http409 = await request(app)
        .post(`/api/admin/printer-devices/${DEVICE_ID}/test-print`)
        .set('Authorization', `Bearer ${token}`)
        .send({ reason: 'Controlled S3K Epson L6460 diagnostic print', idempotencyKey: 'key-http-inv-1' });
      expect(http409.status).toBe(409);
      expect(http409.body.dispatchState).toBe('INVALID_JOB');
      spyBlocked.mockRestore();

      const spy201 = jest.spyOn(svc, 'createAuditableTestPrintJob').mockResolvedValueOnce({
        job: { shortId: 'ok00001', status: 'WAITING' },
        idempotentReplay: false,
        enqueueFailed: false,
        blockedInQueue: false,
        retryable: false,
        dispatchState: 'DISPATCHED_IN_MEMORY',
        queueState: 'in_memory'
      });
      const http201 = await request(app)
        .post(`/api/admin/printer-devices/${DEVICE_ID}/test-print`)
        .set('Authorization', `Bearer ${token}`)
        .send({ reason: 'Controlled S3K Epson L6460 diagnostic print', idempotencyKey: 'key-http-ok-1' });
      expect(http201.status).toBe(201);
      expect(http201.body.dispatchState).toBe('DISPATCHED_IN_MEMORY');
      expect(http201.body.idempotentReplay).toBe(false);
      spy201.mockRestore();
    });

    test('26. Socket.IO unavailable before claim leaves PrintJob WAITING without calling updateMany', async () => {
      queueService._setQueueForTesting(null, false, null);
      mockPrisma.printJob.updateMany.mockClear();
      mockPrisma.printJob.findUnique.mockResolvedValueOnce({
        shortId: 'noio0001',
        status: 'WAITING',
        cost: 0,
        isTest: false,
        machineId: MACHINE_ID,
        printerDeviceId: DEVICE_ID,
        printerWindowsQueueName: QUEUE_NAME,
        printerDevice: { id: DEVICE_ID, machineId: MACHINE_ID, status: 'ACTIVE', approvedAt: new Date(), windowsPrinterName: QUEUE_NAME }
      });

      const direct = await queueService.processJob('noio0001');
      expect(direct).toEqual({ outcome: 'NOT_DISPATCHED', dispatched: false, reason: 'SOCKET_IO_UNAVAILABLE' });
      expect(mockPrisma.printJob.updateMany).not.toHaveBeenCalled();

      mockPrisma.printJob.findUnique.mockResolvedValueOnce({
        shortId: 'noio0001',
        status: 'WAITING',
        cost: 0,
        isTest: false,
        machineId: MACHINE_ID,
        printerDeviceId: DEVICE_ID,
        printerWindowsQueueName: QUEUE_NAME,
        printerDevice: { id: DEVICE_ID, machineId: MACHINE_ID, status: 'ACTIVE', approvedAt: new Date(), windowsPrinterName: QUEUE_NAME }
      });
      const verified = await queueService.enqueueTestPrintWithVerification('noio0001', null);
      // The durable enqueue API must fail closed when Redis is unavailable.
      // It must not invoke the legacy in-memory path or claim the PrintJob.
      expect(verified.outcome).toBe('QUEUE_UNAVAILABLE');
      expect(verified.dispatchState).toBe('WAITING');
      expect(verified.retryable).toBe(true);
      expect(mockPrisma.printJob.updateMany).not.toHaveBeenCalled();
    });

    test('27. Socket emit failure after atomic claim is surfaced and never resets PRINTING for retry', async () => {
      const throwingIo = { to: jest.fn(() => ({ emit: jest.fn(() => { throw new Error('Socket emit failed mid-handoff'); }) })) };
      let dbStatus = 'WAITING';
      const jobRow = {
        shortId: 'emiterr1', status: 'WAITING', cost: 0, isTest: false, machineId: MACHINE_ID, printerDeviceId: DEVICE_ID, printerWindowsQueueName: QUEUE_NAME,
        document: { originalName: 's3k.pdf', filename: '/uploads/emiterr1.pdf' },
        printerDevice: { id: DEVICE_ID, machineId: MACHINE_ID, status: 'ACTIVE', approvedAt: new Date(), windowsPrinterName: QUEUE_NAME }
      };
      mockPrisma.printJob.findUnique.mockImplementation(async () => ({ ...jobRow, status: dbStatus }));
      mockPrisma.printJob.updateMany.mockImplementation(async () => { if (dbStatus !== 'WAITING') return { count: 0 }; dbStatus = 'PRINTING'; return { count: 1 }; });
      queueService._setQueueForTesting(null, false, throwingIo);
      await expect(queueService.processJob('emiterr1')).rejects.toThrow('Socket emit failed mid-handoff');
      expect(dbStatus).toBe('PRINTING');
      expect(mockPrisma.printJob.updateMany).toHaveBeenCalledTimes(1);
    });

        test('28. ALREADY_IN_PROGRESS_IN_MEMORY and QUEUE_WORKER_COMPLETED fail closed (409 RECONCILIATION_REQUIRED) when DB reread fails', async () => {
      const baseJob = {
        id: 'job-reread-1',
        shortId: 'reread01',
        status: 'WAITING',
        machineId: MACHINE_ID,
        printerDeviceId: DEVICE_ID,
        printerWindowsQueueName: QUEUE_NAME
      };
      const baseLog = [{
        action: 'ADMIN_TEST_PRINT_CREATED',
        machineId: MACHINE_ID,
        details: JSON.stringify({
          idempotencyKey: 'key-reread-fail-1',
          printerDeviceId: DEVICE_ID,
          shortId: 'reread01'
        })
      }];

      // Case A: ALREADY_IN_PROGRESS_IN_MEMORY + DB reread throws -> RECONCILIATION_REQUIRED
      const { state: sA, prismaClient: pA } = makeInMemoryTxState({ printJobs: [baseJob], activityLogs: baseLog });
      pA.printJob.findUnique.mockRejectedValueOnce(new Error('DB connection lost during reread'));
      const resA = await createAuditableTestPrintJob({
        printerDeviceId: DEVICE_ID,
        reason: 'Controlled S3K Epson L6460 diagnostic print',
        idempotencyKey: 'key-reread-fail-1',
        user: { id: 'super-1', role: 'SUPERADMIN' },
        prisma: pA,
        storage: { saveGeneratedPdfBuffer: jest.fn(), deleteFile: jest.fn() },
        queue: {
          enqueueTestPrintWithVerification: jest.fn(async () => ({
            outcome: 'ALREADY_IN_PROGRESS_IN_MEMORY',
            dispatchState: 'PRINTING',
            queueState: 'in_memory'
          }))
        }
      });
      expect(resA.enqueueFailed).toBe(true);
      expect(resA.blockedInQueue).toBe(true);
      expect(resA.retryable).toBe(false);
      expect(resA.dispatchState).toBe('RECONCILIATION_REQUIRED');
      expect(sA.activityLogs.some((a) => a.action === 'ADMIN_TEST_PRINT_RECOVERY_BLOCKED')).toBe(true);

      // Case B: QUEUE_WORKER_COMPLETED + DB reread returns null -> RECONCILIATION_REQUIRED (never COMPLETED)
      const { state: sB, prismaClient: pB } = makeInMemoryTxState({ printJobs: [baseJob], activityLogs: baseLog });
      pB.printJob.findUnique.mockResolvedValueOnce(null);
      const resB = await createAuditableTestPrintJob({
        printerDeviceId: DEVICE_ID,
        reason: 'Controlled S3K Epson L6460 diagnostic print',
        idempotencyKey: 'key-reread-fail-1',
        user: { id: 'super-1', role: 'SUPERADMIN' },
        prisma: pB,
        storage: { saveGeneratedPdfBuffer: jest.fn(), deleteFile: jest.fn() },
        queue: {
          enqueueTestPrintWithVerification: jest.fn(async () => ({
            outcome: 'QUEUE_WORKER_COMPLETED',
            dispatchState: 'WORKER_COMPLETED',
            queueState: 'completed'
          }))
        }
      });
      expect(resB.enqueueFailed).toBe(true);
      expect(resB.blockedInQueue).toBe(true);
      expect(resB.retryable).toBe(false);
      expect(resB.dispatchState).toBe('RECONCILIATION_REQUIRED');
      expect(resB.dispatchState).not.toBe('COMPLETED');
      expect(sB.activityLogs.some((a) => a.action === 'ADMIN_TEST_PRINT_RECOVERY_BLOCKED')).toBe(true);

      // Controller returns 409 for RECONCILIATION_REQUIRED
      const app = buildTestApp();
      const superadmin = { id: 'super-1', role: 'SUPERADMIN' };
      mockPrisma.user.findUnique.mockResolvedValueOnce(superadmin);
      const spy409 = jest.spyOn(require('../src/services/printerDeviceTestPrint.service'), 'createAuditableTestPrintJob')
        .mockResolvedValueOnce(resA);
      const http409 = await request(app)
        .post(`/api/admin/printer-devices/${DEVICE_ID}/test-print`)
        .set('Authorization', `Bearer ${signToken(superadmin)}`)
        .send({ reason: 'Controlled S3K Epson L6460 diagnostic print', idempotencyKey: 'key-reread-fail-1' });
      expect(http409.status).toBe(409);
      expect(http409.body.dispatchState).toBe('RECONCILIATION_REQUIRED');
      spy409.mockRestore();
    });

    test('29. Redis unavailable remains retryable WAITING and does not claim or emit', async () => {
      const roomEmit = jest.fn();
      const mockIo = { to: jest.fn(() => ({ emit: roomEmit })) };
      queueService._setQueueForTesting(null, false, mockIo);
      mockPrisma.printJob.updateMany.mockClear();
      const result = await queueService.enqueueTestPrintWithVerification('ipw00001', mockIo);
      expect(result).toMatchObject({ outcome: 'QUEUE_UNAVAILABLE', dispatchState: 'WAITING', retryable: true });
      expect(mockPrisma.printJob.updateMany).not.toHaveBeenCalled();
      expect(roomEmit).not.toHaveBeenCalled();
    });

      });
});
