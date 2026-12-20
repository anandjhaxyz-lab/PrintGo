'use strict';

const request = require('supertest');
const express = require('express');

describe('UP-02 Audit Gap Regression Safeguards', () => {
  afterEach(() => {
    jest.dontMock('../src/services/queueService');
    jest.dontMock('../src/utils/prisma');
    jest.dontMock('../src/services/redisClient');
    jest.dontMock('../src/middlewares/auth');
    jest.dontMock('../src/middlewares/readOnlyGuard');
    jest.resetModules();
    jest.clearAllMocks();
  });

  test('Gap 1: /api/admin/dispatch-job does not double-increment Payment.authorizedPrintAttempts on already-reserved WAITING job', async () => {
    jest.resetModules();

    const payment = {
      id: 'pay-gap-1',
      status: 'SUCCESS',
      authorizedPrintAttempts: 1,
      legacyAttemptsUnknown: false
    };
    const job = {
      id: 'job-gap-1',
      shortId: 'gapwait1',
      status: 'WAITING',
      reservedForRetry: true,
      printAttempts: 0,
      legacyAttemptsUnknown: false,
      paymentId: payment.id,
      cost: 10,
      isTest: false,
      machineId: 'm-gap-1',
      printerDeviceId: null,
      document: { filename: 'doc.pdf', originalName: 'doc.pdf' }
    };

    const mockPrisma = {
      printJob: {
        findUnique: jest.fn(async () => ({ ...job, payment: { ...payment } })),
        findMany: jest.fn(async () => [{ ...job }]),
        updateMany: jest.fn(async ({ where, data }) => {
          if (where.status && job.status !== where.status) return { count: 0 };
          if (data.status) job.status = data.status;
          if (data.reservedForRetry !== undefined) job.reservedForRetry = data.reservedForRetry;
          if (data.printAttempts?.increment) job.printAttempts += data.printAttempts.increment;
          return { count: 1 };
        })
      },
      payment: {
        findUnique: jest.fn(async () => ({ ...payment })),
        updateMany: jest.fn(async ({ data }) => {
          if (data.authorizedPrintAttempts?.increment) {
            payment.authorizedPrintAttempts += data.authorizedPrintAttempts.increment;
          }
          return { count: 1 };
        })
      },
      refund: { findFirst: jest.fn(async () => null) },
      activityLog: { create: jest.fn(async () => ({ id: 'act-1' })) },
      $executeRawUnsafe: jest.fn().mockResolvedValue(1),
      $transaction: jest.fn(async (cb) => cb(mockPrisma))
    };

    jest.doMock('../src/utils/prisma', () => mockPrisma);
    jest.doMock('../src/middlewares/auth', () => ({
      protect: (req, _res, next) => { req.user = { id: 'super-1', role: 'SUPERADMIN' }; next(); },
      restrictTo: () => (_req, _res, next) => next()
    }));
    jest.doMock('../src/middlewares/readOnlyGuard', () => ({
      readOnlyGuard: (_req, _res, next) => next()
    }));
    jest.doMock('../src/services/redisClient', () => ({ connection: null }));

    const queueService = require('../src/services/queueService');
    queueService._setQueueForTesting(null, false, { to: jest.fn(() => ({ emit: jest.fn() })), emit: jest.fn() });

    const adminRoutes = require('../src/modules/admin/admin.routes');
    const app = express();
    app.use(express.json());
    app.use('/api/admin', adminRoutes);

    const res = await request(app)
      .post('/api/admin/dispatch-job')
      .send({ shortId: 'gapwait1' });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.attempts).toBe(1);
    expect(payment.authorizedPrintAttempts).toBe(1); // Not double-incremented to 2
    expect(mockPrisma.payment.updateMany).not.toHaveBeenCalled();
    expect(job.printAttempts).toBe(1);
    expect(job.reservedForRetry).toBe(false);
    expect(job.status).toBe('PRINTING');
  }, 15000);

  test.each([
    'COMPLETED',
    'CANCELLED',
    'CANCELLED_AFTER_PARTIAL_PRINT',
    'PENDING_PAYMENT'
  ])('Gap 2: /api/admin/dispatch-job rejects non-dispatchable status %s upfront with HTTP 409', async (status) => {
    jest.resetModules();

    const mockPrisma = {
      printJob: {
        findUnique: jest.fn(async () => ({
          id: 'job-term-1',
          shortId: 'termjob1',
          status,
          printAttempts: 1,
          legacyAttemptsUnknown: false,
          cost: 10,
          isTest: false
        }))
      }
    };

    jest.doMock('../src/utils/prisma', () => mockPrisma);
    jest.doMock('../src/middlewares/auth', () => ({
      protect: (req, _res, next) => { req.user = { id: 'super-1', role: 'SUPERADMIN' }; next(); },
      restrictTo: () => (_req, _res, next) => next()
    }));
    jest.doMock('../src/middlewares/readOnlyGuard', () => ({
      readOnlyGuard: (_req, _res, next) => next()
    }));
    jest.doMock('../src/services/redisClient', () => ({ connection: null }));

    const adminRoutes = require('../src/modules/admin/admin.routes');
    const app = express();
    app.use(express.json());
    app.use('/api/admin', adminRoutes);

    const res = await request(app)
      .post('/api/admin/dispatch-job')
      .send({ shortId: 'termjob1', reason: 'Operator attempted invalid dispatch on terminal job' });

    expect(res.status).toBe(409);
    expect(res.body.success).toBe(false);
    expect(res.body.error).toBe('INVALID_JOB_STATUS');
  });

  test('Gap 3: failBlockedDeviceDispatch clears reservedForRetry when cancelling a blocked WAITING retry job', async () => {
    jest.resetModules();
    process.env.ENABLE_MULTI_PRINTER_DISPATCH = 'false';

    const updateManyMock = jest.fn().mockResolvedValue({ count: 1 });
    const mockPrisma = {
      printJob: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-blk-1',
          shortId: 'blkretry1',
          status: 'WAITING',
          reservedForRetry: true,
          printAttempts: 1,
          legacyAttemptsUnknown: false,
          cost: 10,
          isTest: false,
          machineId: 'mach-1',
          printerDeviceId: 'dev-1',
          printerWindowsQueueName: 'Epson L6460',
          paymentId: 'pay-blk-1',
          payment: {
            id: 'pay-blk-1',
            status: 'SUCCESS',
            amount: 10,
            authorizedPrintAttempts: 1,
            legacyAttemptsUnknown: false
          },
          printerDevice: {
            id: 'dev-1',
            machineId: 'mach-1',
            status: 'ACTIVE',
            approvedAt: new Date(),
            windowsPrinterName: 'Epson L6460'
          }
        }),
        updateMany: updateManyMock
      },
      printHistory: { create: jest.fn().mockResolvedValue({ id: 'hist-1' }) },
      refund: { findFirst: jest.fn().mockResolvedValue(null) }
    };

    jest.doMock('../src/utils/prisma', () => mockPrisma);
    jest.doMock('../src/services/redisClient', () => ({ connection: null }));
    jest.doMock('../src/modules/payments/payments.service', () => ({
      refundPayment: jest.fn().mockResolvedValue({ status: 'REFUNDED' })
    }));

    const queueService = require('../src/services/queueService');
    const result = await queueService.processJob('blkretry1');

    expect(result.success).toBe(false);
    expect(result.code).toBe('DISPATCH_FEATURE_DISABLED');
    expect(updateManyMock).toHaveBeenCalledWith({
      where: {
        shortId: 'blkretry1',
        status: 'WAITING',
        printerDeviceId: 'dev-1'
      },
      data: {
        status: 'CANCELLED',
        reservedForRetry: false
      }
    });
    delete process.env.ENABLE_MULTI_PRINTER_DISPATCH;
  });

  test('Gap 4: socket NOT_DISPATCHED reconciliation blocks reset when printAttempts >= 3 or legacyAttemptsUnknown is true', async () => {
    jest.resetModules();

    const handlers = {};
    let currentJobState = {
      id: 'job-sock-1',
      shortId: 'sockcap1',
      status: 'PRINTING',
      machineId: 'mach-1',
      printerDeviceId: null,
      printerWindowsQueueName: null,
      cost: 10,
      isTest: false,
      printAttempts: 3,
      legacyAttemptsUnknown: false,
      payment: { status: 'SUCCESS', authorizedPrintAttempts: 3, legacyAttemptsUnknown: false }
    };

    const updateManyMock = jest.fn().mockResolvedValue({ count: 1 });
    const mockPrisma = {
      machine: { findUnique: jest.fn().mockResolvedValue({ id: 'mach-1', name: 'M1', companyId: 'c-1', status: 'ACTIVE' }) },
      printJob: {
        findMany: jest.fn().mockResolvedValue([]),
        findUnique: jest.fn(async () => ({ ...currentJobState })),
        updateMany: updateManyMock
      },
      $transaction: jest.fn(async (cb) => cb(mockPrisma))
    };
    const startPrintingSpy = jest.fn();

    jest.doMock('../src/utils/prisma', () => mockPrisma);
    jest.doMock('../src/services/queueService', () => ({
      MAX_PRINT_ATTEMPTS: 3,
      startPrintingProcess: startPrintingSpy
    }));
    jest.doMock('../src/services/printerAvailability.service', () => ({
      getMachineAvailability: jest.fn().mockResolvedValue(null),
      computePrinterAvailability: jest.fn()
    }));
    jest.doMock('../src/services/printerAgentProtocol.service', () => ({
      handlePrinterAgentHello: jest.fn(),
      handlePrinterDeviceRegistryRequest: jest.fn(),
      handlePrinterInventoryReport: jest.fn(),
      handlePrinterDeviceTelemetry: jest.fn()
    }));
    jest.doMock('../src/services/printerDeviceJobBinding.service', () => ({
      verifyPrinterDeviceReport: jest.fn(() => true),
      authorizePrinterDeviceDispatch: jest.fn(),
      renewPrinterDeviceDispatchLease: jest.fn(),
      releasePrinterDeviceDispatchLease: jest.fn()
    }));

    const setupSockets = require('../src/socket');
    const mockIo = {
      use: jest.fn(),
      on: jest.fn((ev, cb) => { handlers[ev] = cb; }),
      to: jest.fn(() => ({ emit: jest.fn() }))
    };
    setupSockets(mockIo);

    const socketHandlers = {};
    const mockSocket = {
      id: 'sock-1',
      userType: 'printer',
      machineId: 'mach-1',
      machineName: 'M1',
      companyId: 'c-1',
      join: jest.fn(),
      emit: jest.fn(),
      on: jest.fn((ev, cb) => { socketHandlers[ev] = cb; }),
      activeReconciliation: {
        requestId: 'req-cap-1',
        jobIds: new Set(['sockcap1', 'sockleg1']),
        createdAt: Date.now()
      }
    };
    handlers.connection(mockSocket);

    await socketHandlers.job_reconciliation_report({
      requestId: 'req-cap-1',
      jobId: 'sockcap1',
      status: 'NOT_DISPATCHED'
    });
    expect(updateManyMock).not.toHaveBeenCalled();
    expect(startPrintingSpy).not.toHaveBeenCalled();

    // Also test legacyAttemptsUnknown: true with printAttempts = 0
    currentJobState = {
      ...currentJobState,
      shortId: 'sockleg1',
      printAttempts: 0,
      legacyAttemptsUnknown: true,
      payment: { status: 'SUCCESS', authorizedPrintAttempts: 0, legacyAttemptsUnknown: false }
    };
    await socketHandlers.job_reconciliation_report({
      requestId: 'req-cap-1',
      jobId: 'sockleg1',
      status: 'NOT_DISPATCHED'
    });
    expect(updateManyMock).not.toHaveBeenCalled();
    expect(startPrintingSpy).not.toHaveBeenCalled();
  });

  test('Gap 5: refund.service.js blocks refund with 409 when linked PrintJob is WAITING or PRINTING', async () => {
    jest.resetModules();

    const mockPrisma = {
      refund: { findUnique: jest.fn(), findMany: jest.fn() },
      payment: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'pay-ref-blk-1',
          amount: 20,
          currency: 'INR',
          status: 'SUCCESS',
          paymentMethod: 'upi',
          gatewayOrderId: 'order_1',
          refunds: [],
          printJobs: [{ id: 'job-ref-1', shortId: 'refblk1', cost: 20, paymentMode: 'CASHFREE_ONLINE' }]
        })
      },
      printJob: {
        findMany: jest.fn().mockResolvedValue([{ shortId: 'refblk1', status: 'WAITING' }])
      },
      $executeRawUnsafe: jest.fn().mockResolvedValue(1),
      $transaction: jest.fn(async (cb) => cb(mockPrisma))
    };

    jest.doMock('../src/utils/prisma', () => mockPrisma);
    jest.doMock('../src/services/cashfreeGateway.adapter', () => ({
      createRefund: jest.fn(),
      getRefundStatus: jest.fn()
    }));

    const { createRefund } = require('../src/services/refund.service');

    await expect(createRefund({
      paymentId: 'pay-ref-blk-1',
      printJobId: 'job-ref-1',
      amount: 20,
      reason: 'Customer requested refund while retry reserved'
    })).rejects.toMatchObject({
      statusCode: 409
    });
  });

  test('Gap 6: socket NOT_DISPATCHED reconciliation blocks reset when PrintHistory is ambiguous, operator review is open, or refund exists', async () => {
    jest.resetModules();

    const handlers = {};
    const updateManyMock = jest.fn().mockResolvedValue({ count: 1 });
    const printHistoryFindFirst = jest.fn();
    const reconciliationFindFirst = jest.fn();
    const refundFindFirst = jest.fn();
    const startPrintingSpy = jest.fn();

    const mockPrisma = {
      machine: { findUnique: jest.fn().mockResolvedValue({ id: 'mach-1', name: 'M1', companyId: 'c-1', status: 'ACTIVE' }) },
      printJob: {
        findMany: jest.fn().mockResolvedValue([]),
        findUnique: jest.fn(async () => ({
          id: 'job-amb-1',
          shortId: 'ambjob1',
          status: 'PRINTING',
          machineId: 'mach-1',
          printerDeviceId: null,
          printerWindowsQueueName: null,
          cost: 10,
          isTest: false,
          paymentId: 'pay-amb-1',
          printAttempts: 1,
          legacyAttemptsUnknown: false,
          payment: { id: 'pay-amb-1', status: 'SUCCESS', authorizedPrintAttempts: 1, legacyAttemptsUnknown: false }
        })),
        updateMany: updateManyMock
      },
      printHistory: { findFirst: printHistoryFindFirst },
      reconciliationRecord: { findFirst: reconciliationFindFirst },
      refund: { findFirst: refundFindFirst },
      $transaction: jest.fn(async (cb) => cb(mockPrisma))
    };

    jest.doMock('../src/utils/prisma', () => mockPrisma);
    jest.doMock('../src/services/queueService', () => ({
      MAX_PRINT_ATTEMPTS: 3,
      startPrintingProcess: startPrintingSpy
    }));
    jest.doMock('../src/services/printerAvailability.service', () => ({
      getMachineAvailability: jest.fn().mockResolvedValue(null),
      computePrinterAvailability: jest.fn()
    }));
    jest.doMock('../src/services/printerAgentProtocol.service', () => ({
      handlePrinterAgentHello: jest.fn(),
      handlePrinterDeviceRegistryRequest: jest.fn(),
      handlePrinterInventoryReport: jest.fn(),
      handlePrinterDeviceTelemetry: jest.fn()
    }));
    jest.doMock('../src/services/printerDeviceJobBinding.service', () => ({
      verifyPrinterDeviceReport: jest.fn(() => true),
      authorizePrinterDeviceDispatch: jest.fn(),
      renewPrinterDeviceDispatchLease: jest.fn(),
      releasePrinterDeviceDispatchLease: jest.fn()
    }));

    const setupSockets = require('../src/socket');
    setupSockets({
      use: jest.fn(),
      on: jest.fn((ev, cb) => { handlers[ev] = cb; }),
      to: jest.fn(() => ({ emit: jest.fn() }))
    });

    const socketHandlers = {};
    const mockSocket = {
      id: 'sock-amb',
      userType: 'printer',
      machineId: 'mach-1',
      machineName: 'M1',
      companyId: 'c-1',
      join: jest.fn(),
      emit: jest.fn(),
      on: jest.fn((ev, cb) => { socketHandlers[ev] = cb; }),
      activeReconciliation: {
        requestId: 'req-amb-1',
        jobIds: new Set(['ambjob1']),
        createdAt: Date.now()
      }
    };
    handlers.connection(mockSocket);

    // 1) Ambiguous PrintHistory
    printHistoryFindFirst.mockResolvedValueOnce({ id: 'hist-amb', errorDetails: 'Ambiguous outcome: paper jam' });
    reconciliationFindFirst.mockResolvedValue(null);
    refundFindFirst.mockResolvedValue(null);
    await socketHandlers.job_reconciliation_report({ requestId: 'req-amb-1', jobId: 'ambjob1', status: 'NOT_DISPATCHED' });

    // 2) Open STUCK_PRINT_JOB_REQUIRES_OPERATOR_REVIEW
    mockSocket.activeReconciliation.jobIds.add('ambjob1');
    printHistoryFindFirst.mockResolvedValue(null);
    reconciliationFindFirst.mockResolvedValueOnce({ id: 'rec-open', discrepancyType: 'STUCK_PRINT_JOB_REQUIRES_OPERATOR_REVIEW', resolved: false });
    await socketHandlers.job_reconciliation_report({ requestId: 'req-amb-1', jobId: 'ambjob1', status: 'NOT_DISPATCHED' });

    // 3) Active/completed Refund
    mockSocket.activeReconciliation.jobIds.add('ambjob1');
    reconciliationFindFirst.mockResolvedValue(null);
    refundFindFirst.mockResolvedValueOnce({ id: 'ref-done', status: 'SUCCESS' });
    await socketHandlers.job_reconciliation_report({ requestId: 'req-amb-1', jobId: 'ambjob1', status: 'NOT_DISPATCHED' });

    expect(updateManyMock).not.toHaveBeenCalled();
    expect(startPrintingSpy).not.toHaveBeenCalled();
  });

  test('Gap 7: /api/admin/dispatch-job allows already-reserved WAITING attempt 3 and returns queued attempt count in BullMQ async mode', async () => {
    jest.resetModules();

    const payment = {
      id: 'pay-gap-7',
      status: 'SUCCESS',
      authorizedPrintAttempts: 3,
      legacyAttemptsUnknown: false
    };
    const job = {
      id: 'job-gap-7',
      shortId: 'gapres3',
      status: 'WAITING',
      reservedForRetry: true,
      printAttempts: 2,
      legacyAttemptsUnknown: false,
      paymentId: payment.id,
      cost: 10,
      isTest: false,
      machineId: 'm-gap-7',
      printerDeviceId: null,
      document: { filename: 'doc.pdf', originalName: 'doc.pdf' }
    };

    const mockQueue = {
      getJob: jest.fn().mockResolvedValue(null),
      add: jest.fn().mockResolvedValue({
        id: 'print_gapres3',
        getState: jest.fn().mockResolvedValue('waiting')
      })
    };

    const mockPrisma = {
      printJob: {
        findUnique: jest.fn(async () => ({ ...job, payment: { ...payment } })),
        findMany: jest.fn(async () => [{ ...job }]),
        updateMany: jest.fn()
      },
      payment: {
        findUnique: jest.fn(async () => ({ ...payment })),
        updateMany: jest.fn()
      },
      refund: { findFirst: jest.fn(async () => null) },
      activityLog: { create: jest.fn(async () => ({ id: 'act-7' })) },
      $executeRawUnsafe: jest.fn().mockResolvedValue(1),
      $transaction: jest.fn(async (cb) => cb(mockPrisma))
    };

    jest.doMock('../src/utils/prisma', () => mockPrisma);
    jest.doMock('../src/middlewares/auth', () => ({
      protect: (req, _res, next) => { req.user = { id: 'super-1', role: 'SUPERADMIN' }; next(); },
      restrictTo: () => (_req, _res, next) => next()
    }));
    jest.doMock('../src/middlewares/readOnlyGuard', () => ({
      readOnlyGuard: (_req, _res, next) => next()
    }));
    jest.doMock('../src/services/redisClient', () => ({ connection: null }));

    const queueService = require('../src/services/queueService');
    queueService._setQueueForTesting(mockQueue, true, { to: jest.fn(() => ({ emit: jest.fn() })) });

    const adminRoutes = require('../src/modules/admin/admin.routes');
    const app = express();
    app.use(express.json());
    app.use('/api/admin', adminRoutes);

    const res = await request(app)
      .post('/api/admin/dispatch-job')
      .send({ shortId: 'gapres3' });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.queued).toBe(true);
    expect(res.body.attempts).toBe(3); // Pending queued 3rd attempt, not stale 2!
    expect(res.body.maxAttempts).toBe(3);

    // Unreserved WAITING job on the same capped payment MUST still be rejected with 409
    job.reservedForRetry = false;
    const blockedRes = await request(app)
      .post('/api/admin/dispatch-job')
      .send({ shortId: 'gapres3' });

    expect(blockedRes.status).toBe(409);
    expect(blockedRes.body.error).toBe('MAX_PRINT_ATTEMPTS_EXCEEDED');
  }, 15000);

  test('Gap 8: stale options.isAuthorizedRetry=true does not bypass Payment.authorizedPrintAttempts increment when DB reservedForRetry is false', async () => {
    jest.resetModules();

    const payment = {
      id: 'pay-gap-8',
      status: 'SUCCESS',
      authorizedPrintAttempts: 1,
      legacyAttemptsUnknown: false
    };
    const job = {
      id: 'job-gap-8',
      shortId: 'gapstale1',
      status: 'WAITING',
      reservedForRetry: false,
      printAttempts: 1,
      legacyAttemptsUnknown: false,
      paymentId: payment.id,
      cost: 10,
      isTest: false,
      machineId: 'm-gap-8',
      printerDeviceId: null,
      document: { filename: 'doc.pdf', originalName: 'doc.pdf' }
    };

    const mockPrisma = {
      printJob: {
        findUnique: jest.fn(async () => ({ ...job, payment: { ...payment } })),
        updateMany: jest.fn(async ({ data }) => {
          if (data.status) job.status = data.status;
          if (data.printAttempts?.increment) job.printAttempts += data.printAttempts.increment;
          return { count: 1 };
        })
      },
      payment: {
        findUnique: jest.fn(async () => ({ ...payment })),
        updateMany: jest.fn(async ({ data }) => {
          if (data.authorizedPrintAttempts?.increment) {
            payment.authorizedPrintAttempts += data.authorizedPrintAttempts.increment;
          }
          return { count: 1 };
        })
      },
      refund: { findFirst: jest.fn(async () => null) },
      activityLog: { create: jest.fn(async () => ({ id: 'act-8' })) },
      $executeRawUnsafe: jest.fn().mockResolvedValue(1),
      $transaction: jest.fn(async (cb) => cb(mockPrisma))
    };

    jest.doMock('../src/utils/prisma', () => mockPrisma);
    jest.doMock('../src/services/redisClient', () => ({ connection: null }));

    const queueService = require('../src/services/queueService');
    queueService._setQueueForTesting(null, false, { to: jest.fn(() => ({ emit: jest.fn() })) });

    const res = await queueService.processJob('gapstale1', { isAuthorizedRetry: true });
    expect(res.success).toBe(true);
    expect(res.attempts).toBe(2);
    expect(payment.authorizedPrintAttempts).toBe(2);
    expect(job.printAttempts).toBe(2);
  });

  test('Gap 9: dispatch endpoint fails closed when queue fallback returns undefined', async () => {
    jest.resetModules();

    const mockPrisma = {
      printJob: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-undefined-dispatch',
          shortId: 'undefdisp1',
          status: 'WAITING',
          reservedForRetry: false,
          printAttempts: 0,
          legacyAttemptsUnknown: false,
          paymentId: null,
          cost: 0,
          isTest: false,
          machineId: 'machine-1',
          machine: { id: 'machine-1' },
          payment: null
        })
      }
    };

    jest.doMock('../src/utils/prisma', () => mockPrisma);
    jest.doMock('../src/middlewares/auth', () => ({
      protect: (req, _res, next) => { req.user = { id: 'super-1', role: 'SUPERADMIN' }; next(); },
      restrictTo: () => (_req, _res, next) => next()
    }));
    jest.doMock('../src/middlewares/readOnlyGuard', () => ({
      readOnlyGuard: (_req, _res, next) => next()
    }));
    jest.doMock('../src/services/redisClient', () => ({ connection: null }));

    const queueService = require('../src/services/queueService');
    queueService.startPrintingProcess = jest.fn().mockResolvedValue(undefined);

    const adminRoutes = require('../src/modules/admin/admin.routes');
    const app = express();
    app.use(express.json());
    app.use('/api/admin', adminRoutes);

    const res = await request(app)
      .post('/api/admin/dispatch-job')
      .send({ shortId: 'undefdisp1' });

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({
      success: false,
      error: 'DISPATCH_NOT_CONFIRMED'
    });
    expect(queueService.startPrintingProcess).toHaveBeenCalledTimes(1);
  });});
