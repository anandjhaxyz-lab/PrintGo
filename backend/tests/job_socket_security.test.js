'use strict';

const request = require('supertest');
const express = require('express');

describe('PrintGo Socket.IO job_status_changed Security, Sanitization, Scoping & Deduplication', () => {
  const originalGlobalIo = global.io;

  afterEach(() => {
    global.io = originalGlobalIo;
    jest.dontMock('../src/utils/prisma');
    jest.dontMock('../src/modules/jobs/jobs.service');
    jest.dontMock('../src/modules/payments/payments.service');
    jest.dontMock('../src/middlewares/auth');
    jest.dontMock('../src/middlewares/readOnlyGuard');
    jest.dontMock('../src/middlewares/session');
    jest.dontMock('../src/services/queueService');
    jest.dontMock('../src/utils/demoPaymentGuard');
    jest.dontMock('@prisma/client');
    jest.resetModules();
    jest.clearAllMocks();
  });

  function createSpyIo() {
    const roomEvents = [];
    const globalEvents = [];
    const io = {
      emit: jest.fn((event, payload) => {
        globalEvents.push({ event, payload });
      }),
      to: jest.fn((room) => ({
        emit: jest.fn((event, payload) => {
          roomEvents.push({ room, event, payload });
        })
      })),
      roomEvents,
      globalEvents
    };
    return io;
  }

  function makeRawSensitiveJob(overrides = {}) {
    return {
      id: 'job-sec-uuid-1',
      shortId: 'SECJOB01',
      status: 'COMPLETED',
      cost: 42.5,
      machineId: 'mach-tenant-a',
      printerDeviceId: 'dev-epson-a',
      printerWindowsQueueName: 'EPSON L6460 Series',
      paymentId: 'pay-sec-1',
      paymentMode: 'CASHFREE_ONLINE',
      color: 'color',
      duplex: 'double',
      copies: 2,
      pagesToPrint: 5,
      pageRangeType: 'custom',
      customRange: '1-5',
      paperSize: 'A4',
      paperType: 'plain',
      pricingSnapshot: JSON.stringify({ sessionId: 'sess-secret-token', internalMargin: 9.9 }),
      encryptedKey: 'SUPER_SECRET_ENCRYPTED_AES_KEY',
      iv: 'SUPER_SECRET_IV_VECTOR',
      isTest: false,
      printAttempts: 1,
      legacyAttemptsUnknown: false,
      reservedForRetry: false,
      createdAt: '2026-12-20T00:00:00.000Z',
      updatedAt: '2026-12-20T00:05:00.000Z',
      machine: {
        id: 'mach-tenant-a',
        name: 'Shop Alpha Kiosk',
        companyId: 'company-alpha',
        machineKey: 'SECRET_MACHINE_KEY_HASH',
        publicKey: 'RSA_PUBLIC_KEY',
        installationPublicKey: 'ECDSA_INSTALL_KEY'
      },
      document: {
        id: 'doc-sec-1',
        originalName: 'invoice-copy.pdf',
        filename: 'uploads/private/secret-uuid-doc.pdf',
        pages: 5
      },
      payment: {
        id: 'pay-sec-1',
        gatewayOrderId: 'cf_order_secret_999',
        gatewayPaymentId: 'cf_pay_secret_999',
        amount: 42.5,
        status: 'SUCCESS',
        confirmedBy: 'staff@alpha.test'
      },
      invoice: {
        id: 'inv-sec-1',
        invoiceNumber: 'INV-2026-999',
        totalAmount: 42.5,
        customerTaxId: '29ABCDE1234F1Z5'
      },
      refund: {
        id: 'ref-sec-1',
        cfRefundId: 'cf_ref_secret_999',
        amount: 42.5
      },
      customer: {
        id: 'cust-1',
        phone: '+919999999999',
        email: 'customer@example.com'
      },
      printHistory: [{ id: 'hist-1', errorDetails: 'internal debug' }],
      ...overrides
    };
  }

  function assertSanitizedJobPayload(payload, expectedOverrides = {}) {
    expect(payload).toBeDefined();
    expect(payload).toMatchObject({
      id: 'job-sec-uuid-1',
      shortId: 'SECJOB01',
      status: 'COMPLETED',
      cost: 42.5,
      machineId: 'mach-tenant-a',
      printerDeviceId: 'dev-epson-a',
      printerWindowsQueueName: 'EPSON L6460 Series',
      paymentMode: 'CASHFREE_ONLINE',
      color: 'color',
      duplex: 'double',
      copies: 2,
      pagesToPrint: 5,
      pageRangeType: 'custom',
      customRange: '1-5',
      paperSize: 'A4',
      paperType: 'plain',
      isTest: false,
      printAttempts: 1,
      reservedForRetry: false,
      machine: {
        id: 'mach-tenant-a',
        name: 'Shop Alpha Kiosk',
        companyId: 'company-alpha'
      },
      document: {
        id: 'doc-sec-1',
        originalName: 'invoice-copy.pdf',
        pages: 5
      },
      ...expectedOverrides
    });

    // Must omit payment property completely so AdminDashboard.jsx preserves previously loaded payment metadata
    expect(Object.prototype.hasOwnProperty.call(payload, 'payment')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(payload, 'encryptedKey')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(payload, 'iv')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(payload, 'pricingSnapshot')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(payload, 'invoice')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(payload, 'refund')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(payload, 'customer')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(payload, 'printHistory')).toBe(false);
    expect(payload.document.filename).toBeUndefined();
    expect(payload.machine.machineKey).toBeUndefined();
    expect(payload.machine.publicKey).toBeUndefined();
    expect(payload.machine.installationPublicKey).toBeUndefined();

    const serialized = JSON.stringify(payload);
    for (const secretMarker of [
      'SUPER_SECRET_ENCRYPTED_AES_KEY',
      'SUPER_SECRET_IV_VECTOR',
      'sess-secret-token',
      'cf_order_secret_999',
      'cf_pay_secret_999',
      'INV-2026-999',
      'cf_ref_secret_999',
      'SECRET_MACHINE_KEY_HASH',
      'uploads/private/secret-uuid-doc.pdf',
      'customer@example.com',
      '+919999999999'
    ]) {
      expect(serialized).not.toContain(secretMarker);
    }
  }

  test('1. sanitizeJobStatusEventPayload and emitJobStatusChanged strip secrets/relations and preserve frontend-compatible fields', () => {
    const {
      sanitizeJobStatusEventPayload,
      emitJobStatusChanged
    } = require('../src/utils/jobSocketEvents');

    const rawJob = makeRawSensitiveJob();
    const sanitized = sanitizeJobStatusEventPayload(rawJob);
    assertSanitizedJobPayload(sanitized);

    const spyIo = createSpyIo();
    emitJobStatusChanged(spyIo, rawJob);

    expect(spyIo.emit).not.toHaveBeenCalled();
    expect(spyIo.globalEvents).toHaveLength(0);

    const rooms = spyIo.roomEvents.map((e) => e.room);
    expect(rooms).toEqual([
      'machine_mach-tenant-a',
      'job_SECJOB01',
      'company_company-alpha',
      'superadmins'
    ]);
    expect(rooms).not.toContain('admins');
    expect(rooms).not.toContain('company_company-beta');
    for (const entry of spyIo.roomEvents) {
      expect(entry.event).toBe('job_status_changed');
      assertSanitizedJobPayload(entry.payload);
    }
  });

  test('2. Prisma $extends printJob.update hook sanitizes result and broadcasts strictly once per authorized room', async () => {
    jest.resetModules();
    const rawJob = makeRawSensitiveJob();
    const spyIo = createSpyIo();
    global.io = spyIo;

    jest.doMock('@prisma/client', () => ({
      PrismaClient: jest.fn().mockImplementation(() => ({
        $extends: (ext) => ({
          printJob: {
            update: (args) => ext.query.printJob.update({
              model: 'PrintJob',
              operation: 'update',
              args,
              query: async () => rawJob
            })
          }
        })
      }))
    }));

    const prisma = require('../src/utils/prisma');
    const returned = await prisma.printJob.update({
      where: { id: rawJob.id },
      data: { status: 'COMPLETED' }
    });

    // DB caller still gets full record; Socket.IO receives strictly sanitized payload
    expect(returned.encryptedKey).toBe('SUPER_SECRET_ENCRYPTED_AES_KEY');
    expect(spyIo.emit).not.toHaveBeenCalled();
    expect(spyIo.roomEvents.map((e) => e.room)).toEqual([
      'machine_mach-tenant-a',
      'job_SECJOB01',
      'company_company-alpha',
      'superadmins'
    ]);
    for (const entry of spyIo.roomEvents) {
      assertSanitizedJobPayload(entry.payload);
    }
  });

  test('3. jobs.controller updateJobStatus and resolveAmbiguity never emit globally and never duplicate Prisma emissions', async () => {
    jest.resetModules();
    const rawJob = makeRawSensitiveJob();
    const spyIo = createSpyIo();
    global.io = spyIo;

    const mockJobsService = {
      updateJobStatus: jest.fn(async () => {
        // Simulate Prisma $extends emission on the same global.io instance
        const { emitJobStatusChanged } = require('../src/utils/jobSocketEvents');
        emitJobStatusChanged(global.io, rawJob);
        return rawJob;
      }),
      resolveAmbiguousJob: jest.fn(async () => {
        const { emitJobStatusChanged } = require('../src/utils/jobSocketEvents');
        emitJobStatusChanged(global.io, rawJob);
        return rawJob;
      })
    };

    jest.doMock('../src/modules/jobs/jobs.service', () => mockJobsService);
    jest.doMock('../src/middlewares/auth', () => ({
      protect: (req, _res, next) => {
        req.user = { id: 'fran-a', role: 'FRANCHISEE', companyId: 'company-alpha' };
        next();
      },
      restrictTo: () => (_req, _res, next) => next()
    }));
    jest.doMock('../src/middlewares/session', () => ({
      requireSessionOrUser: (_req, _res, next) => next()
    }));
    jest.doMock('../src/middlewares/readOnlyGuard', () => ({
      readOnlyGuard: (_req, _res, next) => next()
    }));

    const jobsRoutes = require('../src/modules/jobs/jobs.routes');
    const app = express();
    app.use(express.json());
    app.set('io', spyIo);
    app.use('/api/jobs', jobsRoutes);

    const statusRes = await request(app)
      .put('/api/jobs/SECJOB01/status')
      .send({ status: 'COMPLETED', physicalConfirmation: true, reason: 'Verified print output cleanly' });
    expect(statusRes.status).toBe(200);
    expect(spyIo.emit).not.toHaveBeenCalled();
    expect(spyIo.roomEvents.filter((e) => e.room === 'company_company-alpha')).toHaveLength(1);
    expect(spyIo.roomEvents.filter((e) => e.room === 'superadmins')).toHaveLength(1);

    spyIo.roomEvents.length = 0;
    const resolveRes = await request(app)
      .post('/api/jobs/SECJOB01/resolve-ambiguity')
      .send({ outcome: 'COMPLETED', physicalConfirmation: true, reason: 'Verified print output cleanly' });
    expect(resolveRes.status).toBe(200);
    expect(spyIo.emit).not.toHaveBeenCalled();
    expect(spyIo.roomEvents.filter((e) => e.room === 'company_company-alpha')).toHaveLength(1);
    expect(spyIo.roomEvents.filter((e) => e.room === 'superadmins')).toHaveLength(1);
    for (const entry of spyIo.roomEvents) {
      assertSanitizedJobPayload(entry.payload);
    }

    // Fallback test when global.io is unset (mocked Prisma without extension): controller emits scoped & sanitized (never global)
    spyIo.roomEvents.length = 0;
    global.io = undefined;
    mockJobsService.resolveAmbiguousJob.mockResolvedValueOnce(rawJob);

    const fallbackRes = await request(app)
      .post('/api/jobs/SECJOB01/resolve-ambiguity')
      .send({ outcome: 'COMPLETED', physicalConfirmation: true, reason: 'Verified print output cleanly' });
    expect(fallbackRes.status).toBe(200);
    expect(spyIo.emit).not.toHaveBeenCalled();
    expect(spyIo.roomEvents.map((e) => e.room)).toEqual([
      'machine_mach-tenant-a',
      'job_SECJOB01',
      'company_company-alpha',
      'superadmins'
    ]);
    for (const entry of spyIo.roomEvents) {
      assertSanitizedJobPayload(entry.payload);
    }
  });

  test('4. admin.controller confirmCashPayment and payments.controller refundOrder/demoPayment deduplicate when global.io matches and sanitize fallback', async () => {
    jest.resetModules();
    const rawWaitingJob = makeRawSensitiveJob({ status: 'WAITING' });
    const rawCancelledJob = makeRawSensitiveJob({ status: 'CANCELLED' });
    const spyIo = createSpyIo();

    const mockPrisma = {
      printJob: {
        findUnique: jest.fn(async () => makeRawSensitiveJob({ status: 'PENDING_PAYMENT', paymentMode: 'CASH_AT_COUNTER' })),
        update: jest.fn(async () => rawWaitingJob)
      },
      payment: {
        create: jest.fn(async () => ({ id: 'pay-new', amount: 42.5, status: 'SUCCESS', paymentMethod: 'cash' }))
      },
      transaction: { create: jest.fn(async () => ({ id: 'txn-1' })) },
      auditLog: { create: jest.fn(async () => ({ id: 'aud-1' })) },
      $transaction: jest.fn(async (cb) => {
        const result = await cb(mockPrisma);
        // Simulate Prisma $extends emission inside transaction when global.io is set
        if (global.io) {
          const { emitJobStatusChanged } = require('../src/utils/jobSocketEvents');
          emitJobStatusChanged(global.io, result.updatedJob || rawWaitingJob);
        }
        return result;
      })
    };

    const mockPaymentsService = {
      refundPayment: jest.fn(async () => {
        if (global.io) {
          const { emitJobStatusChanged } = require('../src/utils/jobSocketEvents');
          emitJobStatusChanged(global.io, rawCancelledJob);
        }
        return rawCancelledJob;
      })
    };

    jest.doMock('../src/utils/prisma', () => mockPrisma);
    jest.doMock('../src/modules/payments/payments.service', () => mockPaymentsService);
    jest.doMock('../src/services/queueService', () => ({
      startPrintingProcess: jest.fn().mockResolvedValue({ success: true })
    }));
    jest.doMock('../src/utils/demoPaymentGuard', () => ({
      isDemoPaymentPermitted: () => true,
      isDemoAccessCodeRequired: () => false,
      isDemoAccessRateLimited: () => false,
      recordDemoAccessFailure: jest.fn(),
      clearDemoAccessFailures: jest.fn()
    }));

    const adminController = require('../src/modules/admin/admin.controller');
    const paymentsController = require('../src/modules/payments/payments.controller');

    // Case A: global.io === req.app.get('io') (production wiring) -> zero duplicate job_status_changed
    global.io = spyIo;
    const makeRes = () => ({ status: jest.fn().mockReturnThis(), json: jest.fn() });

    await adminController.confirmCashPayment(
      {
        params: { shortId: 'SECJOB01' },
        body: { amount: 42.5 },
        user: { id: 'staff-a', role: 'STAFF', companyId: 'company-alpha', email: 'staff@alpha.test' },
        app: { get: () => spyIo }
      },
      makeRes(),
      jest.fn()
    );
    const cashJobEvents = spyIo.roomEvents.filter((e) => e.event === 'job_status_changed');
    expect(cashJobEvents.filter((e) => e.room === 'superadmins')).toHaveLength(1);
    expect(cashJobEvents.filter((e) => e.room === 'company_company-alpha')).toHaveLength(1);
    expect(cashJobEvents.filter((e) => e.room === 'machine_mach-tenant-a')).toHaveLength(1);
    expect(cashJobEvents.filter((e) => e.room === 'job_SECJOB01')).toHaveLength(1);
    expect(cashJobEvents.filter((e) => e.room === 'admins')).toHaveLength(0);
    for (const entry of cashJobEvents) {
      assertSanitizedJobPayload(entry.payload, { status: 'WAITING' });
    }

    spyIo.roomEvents.length = 0;
    await paymentsController.refundOrder(
      {
        params: { id: 'SECJOB01' },
        body: { reason: 'Customer requested refund' },
        user: { id: 'super-1', role: 'SUPERADMIN' },
        app: { get: () => spyIo }
      },
      makeRes(),
      jest.fn()
    );
    const refundJobEvents = spyIo.roomEvents.filter((e) => e.event === 'job_status_changed');
    expect(refundJobEvents.filter((e) => e.room === 'superadmins')).toHaveLength(1);
    for (const entry of refundJobEvents) {
      assertSanitizedJobPayload(entry.payload, { status: 'CANCELLED' });
    }

    // Case B: global.io undefined (isolated mocked test) -> controller fallback emits once, scoped & sanitized
    global.io = undefined;
    spyIo.roomEvents.length = 0;
    mockPrisma.printJob.findUnique.mockResolvedValueOnce(
      makeRawSensitiveJob({ status: 'PENDING_PAYMENT', paymentMode: 'DEMO_SIMULATION' })
    );

    await paymentsController.demoPayment(
      {
        params: { id: 'SECJOB01' },
        body: {},
        user: { id: 'super-1', role: 'SUPERADMIN' },
        app: { get: () => spyIo }
      },
      makeRes(),
      jest.fn()
    );
    const demoJobEvents = spyIo.roomEvents.filter((e) => e.event === 'job_status_changed');
    expect(demoJobEvents.map((e) => e.room)).toEqual([
      'machine_mach-tenant-a',
      'job_SECJOB01',
      'company_company-alpha',
      'superadmins'
    ]);
    for (const entry of demoJobEvents) {
      assertSanitizedJobPayload(entry.payload, { status: 'WAITING' });
    }
  });
});
