'use strict';

const request = require('supertest');
const express = require('express');

describe('UP-03 Ambiguity Lockout Safety & Operator Resolution Guarantees', () => {
  afterEach(() => {
    jest.dontMock('../src/utils/prisma');
    jest.dontMock('../src/modules/payments/payments.service');
    jest.dontMock('../src/services/printerAvailability.service');
    jest.dontMock('../src/services/printerAgentProtocol.service');
    jest.dontMock('../src/services/printerDeviceJobBinding.service');
    jest.dontMock('../src/services/queueService');
    jest.dontMock('../src/middlewares/auth');
    jest.dontMock('../src/middlewares/readOnlyGuard');
    jest.dontMock('../src/middlewares/session');
    jest.resetModules();
    jest.clearAllMocks();
  });

  function setupSocketHarness({ currentJob, printHistoryAmbiguous = null, openReview = null, updateManyCount = 1, activityLogs = [] }) {
    jest.resetModules();
    const handlers = {};
    let jobState = { ...currentJob };
    const printHistories = [];
    const reconciliationRecords = openReview ? [{ ...openReview }] : [];
    const refundCalls = [];

    const mockPrisma = {
      machine: { findUnique: jest.fn().mockResolvedValue({ id: jobState.machineId, name: 'M1', companyId: 'comp-1', status: 'ACTIVE' }) },
      printJob: {
        findMany: jest.fn().mockResolvedValue([]),
        findUnique: jest.fn(async () => ({ ...jobState })),
        updateMany: jest.fn(async ({ where, data }) => {
          if (updateManyCount === 0 || (where.status && jobState.status !== where.status)) {
            return { count: 0 };
          }
          Object.assign(jobState, data);
          return { count: 1 };
        }),
        update: jest.fn(async ({ data }) => {
          Object.assign(jobState, data);
          return { ...jobState };
        })
      },
      printHistory: {
        findFirst: jest.fn(async () => printHistoryAmbiguous),
        create: jest.fn(async ({ data }) => {
          const rec = { id: `hist-${printHistories.length + 1}`, ...data };
          printHistories.push(rec);
          return rec;
        })
      },
      reconciliationRecord: {
        findFirst: jest.fn(async ({ where }) => (
          reconciliationRecords.find((r) =>
            r.printJobId === where.printJobId &&
            r.discrepancyType === where.discrepancyType &&
            r.resolved === where.resolved
          ) || null
        )),
        create: jest.fn(async ({ data }) => {
          const rec = { id: `rec-${reconciliationRecords.length + 1}`, ...data };
          reconciliationRecords.push(rec);
          return rec;
        }),
        updateMany: jest.fn(async ({ where, data }) => {
          let count = 0;
          for (const rec of reconciliationRecords) {
            if (
              rec.printJobId === where.printJobId &&
              rec.discrepancyType === where.discrepancyType &&
              rec.resolved === where.resolved
            ) {
              Object.assign(rec, data);
              count++;
            }
          }
          return { count };
        })
      },
      activityLog: {
        findMany: jest.fn(async () => activityLogs)
      },
      $queryRaw: jest.fn().mockResolvedValue([{ id: jobState.id }]),
      $transaction: jest.fn(async (cb) => cb(mockPrisma))
    };

    jest.doMock('../src/utils/prisma', () => mockPrisma);
    jest.doMock('../src/modules/payments/payments.service', () => ({
      refundPayment: jest.fn(async (...args) => {
        refundCalls.push(args);
        return { status: 'REFUNDED' };
      })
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
    const actualQueueService = jest.requireActual('../src/services/queueService');
    jest.doMock('../src/services/queueService', () => ({
      ...actualQueueService,
      MAX_PRINT_ATTEMPTS: 3,
      startPrintingProcess: jest.fn()
    }));

    const setupSockets = require('../src/socket');
    const mockSocket = {
      id: 'sock-up03',
      userType: 'printer',
      machineId: jobState.machineId,
      machineName: 'M1',
      companyId: 'comp-1',
      join: jest.fn(),
      emit: jest.fn(),
      on: jest.fn((ev, cb) => { handlers[ev] = cb; })
    };
    let connCb;
    setupSockets({
      use: jest.fn(),
      on: jest.fn((ev, cb) => { if (ev === 'connection') connCb = cb; }),
      to: jest.fn(() => ({ emit: jest.fn() }))
    });
    connCb(mockSocket);

    return {
      handlers,
      mockSocket,
      mockPrisma,
      getJobState: () => jobState,
      printHistories,
      reconciliationRecords,
      refundCalls
    };
  }

  test('1. Late/concurrent print_physical_error and print_spooler_error never overwrite COMPLETED or CANCELLED_AFTER_PARTIAL_PRINT and never trigger refund', async () => {
    for (const terminalStatus of ['COMPLETED', 'CANCELLED_AFTER_PARTIAL_PRINT']) {
      const ctx = setupSocketHarness({
        currentJob: {
          id: 'job-race-1',
          shortId: 'race0001',
          status: terminalStatus,
          machineId: 'mach-1',
          paymentId: 'pay-race-1',
          payment: { id: 'pay-race-1', status: 'SUCCESS', paymentMethod: 'upi' },
          printerDeviceId: null,
          printerWindowsQueueName: null
        }
      });

      await ctx.handlers.print_physical_error({ jobId: 'race0001', error: 'Delayed error' });
      await ctx.handlers.print_spooler_error({ jobId: 'race0001', error: 'Delayed spooler failure' });

      expect(ctx.getJobState().status).toBe(terminalStatus);
      expect(ctx.mockPrisma.printJob.updateMany).not.toHaveBeenCalled();
      expect(ctx.refundCalls).toHaveLength(0);
    }

    // Also test concurrent race where initial read saw PRINTING but conditional updateMany loses to operator resolution (count = 0)
    const raceLoss = setupSocketHarness({
      currentJob: {
        id: 'job-race-loss',
        shortId: 'raceloss',
        status: 'PRINTING',
        machineId: 'mach-1',
        paymentId: 'pay-race-loss',
        payment: { id: 'pay-race-loss', status: 'SUCCESS', paymentMethod: 'upi' },
        printerDeviceId: null
      },
      updateManyCount: 0
    });
    await raceLoss.handlers.print_physical_error({ jobId: 'raceloss', error: 'Concurrent failure' });
    await raceLoss.handlers.print_physical_success({ jobId: 'raceloss', wasSeenInQueue: true });
    expect(raceLoss.refundCalls).toHaveLength(0);
    expect(raceLoss.printHistories).toHaveLength(0);
  });

  test('2. Ambiguity/review-locked PRINTING job blocks unverified print_physical_success and delayed error/refund, while Event 307 closes review', async () => {
    const ctx = setupSocketHarness({
      currentJob: {
        id: 'job-amb-lock',
        shortId: 'amblock1',
        status: 'PRINTING',
        machineId: 'mach-1',
        paymentId: 'pay-amb-lock',
        payment: { id: 'pay-amb-lock', status: 'SUCCESS', paymentMethod: 'upi' },
        printerDeviceId: null
      },
      printHistoryAmbiguous: { id: 'hist-amb-1', errorDetails: 'Ambiguous outcome: timeout' },
      openReview: {
        id: 'rec-amb-1',
        printJobId: 'job-amb-lock',
        discrepancyType: 'STUCK_PRINT_JOB_REQUIRES_OPERATOR_REVIEW',
        resolved: false
      }
    });

    await ctx.handlers.print_physical_success({ jobId: 'amblock1', wasSeenInQueue: true });
    await ctx.handlers.print_physical_error({ jobId: 'amblock1', error: 'Late error' });
    expect(ctx.getJobState().status).toBe('PRINTING');
    expect(ctx.refundCalls).toHaveLength(0);
    expect(ctx.reconciliationRecords[0].resolved).toBe(false);

    // Positive Windows PrintService Event 307 proof CAN complete and closes open review record
    await ctx.handlers.print_physical_success({
      jobId: 'amblock1',
      completionEvidence: 'windows_printservice_event_307',
      wasSeenInQueue: true
    });
    expect(ctx.getJobState().status).toBe('COMPLETED');
    expect(ctx.reconciliationRecords[0].resolved).toBe(true);
    expect(ctx.mockSocket.emit).toHaveBeenCalledWith('ack_job_completed', { jobId: 'amblock1' });
  });

  test('3. PaperJam / in-queue physical error stays ambiguous in PRINTING, and non-jam physical error uses idempotency key & respects cash-at-counter', async () => {
    const jamCtx = setupSocketHarness({
      currentJob: {
        id: 'job-jam-1',
        shortId: 'jam00001',
        status: 'PRINTING',
        machineId: 'mach-1',
        paymentId: 'pay-jam-1',
        payment: { id: 'pay-jam-1', status: 'SUCCESS', paymentMethod: 'upi' },
        printerDeviceId: null
      }
    });
    await jamCtx.handlers.print_physical_error({ jobId: 'jam00001', error: 'PaperJam', wasSeenInQueue: true });
    expect(jamCtx.getJobState().status).toBe('PRINTING');
    expect(jamCtx.refundCalls).toHaveLength(0);
    expect(jamCtx.reconciliationRecords).toHaveLength(1);
    expect(jamCtx.reconciliationRecords[0].discrepancyType).toBe('STUCK_PRINT_JOB_REQUIRES_OPERATOR_REVIEW');

    // Online pre-paper physical error triggers single idempotent refund with preserveJobStatus
    const onlineCtx = setupSocketHarness({
      currentJob: {
        id: 'job-phys-1',
        shortId: 'phys0001',
        status: 'PRINTING',
        machineId: 'mach-1',
        paymentId: 'pay-phys-1',
        payment: { id: 'pay-phys-1', status: 'SUCCESS', paymentMethod: 'upi' },
        printerDeviceId: null
      }
    });
    await onlineCtx.handlers.print_physical_error({ jobId: 'phys0001', error: 'Offline' });
    await onlineCtx.handlers.print_physical_error({ jobId: 'phys0001', error: 'Offline' });
    expect(onlineCtx.refundCalls).toHaveLength(1);
    expect(onlineCtx.refundCalls[0][3]).toEqual(expect.objectContaining({
      initiatedBy: 'SYSTEM',
      preserveJobStatus: true,
      idempotencyKey: 'agent_physical_error_job-phys-1_pay-phys-1'
    }));

    // Cash-at-counter physical error creates manual cash review and never calls Cashfree refundPayment
    const cashCtx = setupSocketHarness({
      currentJob: {
        id: 'job-cash-phys',
        shortId: 'cashp001',
        status: 'PRINTING',
        machineId: 'mach-1',
        paymentId: 'pay-cash-1',
        paymentMode: 'CASH_AT_COUNTER',
        payment: { id: 'pay-cash-1', status: 'SUCCESS', amount: 20, paymentMethod: 'cash', gatewayOrderId: 'cash_order_1' },
        printerDeviceId: null
      }
    });
    await cashCtx.handlers.print_physical_error({ jobId: 'cashp001', error: 'Offline' });
    expect(cashCtx.refundCalls).toHaveLength(0);
    expect(cashCtx.reconciliationRecords.some((r) => r.discrepancyType === 'CASH_REFUND_REQUIRES_MANUAL_SETTLEMENT')).toBe(true);
  });

  test('4. print_physical_ambiguous opens idempotent ReconciliationRecord and resolveAmbiguousJob closes it and releases device lease', async () => {
    const ctx = setupSocketHarness({
      currentJob: {
        id: 'job-amb-rec',
        shortId: 'ambrec01',
        status: 'PRINTING',
        machineId: 'mach-1',
        paymentId: 'pay-amb-rec',
        printerDeviceId: null
      }
    });

    await ctx.handlers.print_physical_ambiguous({ jobId: 'ambrec01', reason: 'Spooler timeout', wasSeenInQueue: true });
    await ctx.handlers.print_physical_ambiguous({ jobId: 'ambrec01', reason: 'Reconnect duplicate', wasSeenInQueue: false });
    expect(ctx.reconciliationRecords).toHaveLength(1);
    expect(ctx.reconciliationRecords[0].resolved).toBe(false);

    // Test resolveAmbiguousJob closing open ReconciliationRecord + releasing lease
    jest.resetModules();
    let jobRow = {
      id: 'job-resolve-1',
      shortId: 'resolv01',
      status: 'PRINTING',
      machineId: 'mach-1',
      printerDeviceId: 'dev-epson',
      machine: { id: 'mach-1', companyId: 'comp-1' }
    };
    const openReviews = [{
      id: 'rev-1',
      printJobId: 'job-resolve-1',
      discrepancyType: 'STUCK_PRINT_JOB_REQUIRES_OPERATOR_REVIEW',
      resolved: false,
      resolutionNotes: null
    }];
    const leases = [{
      printerDeviceId: 'dev-epson',
      jobShortId: 'resolv01',
      releasedAt: null
    }];
    const resolvePrisma = {
      $queryRaw: jest.fn().mockResolvedValue([{ id: jobRow.id }]),
      $transaction: jest.fn(async (cb) => cb(resolvePrisma)),
      printJob: {
        findUnique: jest.fn(async () => ({ ...jobRow })),
        update: jest.fn(async ({ data }) => {
          jobRow = { ...jobRow, ...data };
          return { ...jobRow };
        })
      },
      printHistory: { create: jest.fn(async ({ data }) => data) },
      activityLog: { create: jest.fn(async ({ data }) => data) },
      reconciliationRecord: {
        updateMany: jest.fn(async ({ where, data }) => {
          let count = 0;
          for (const r of openReviews) {
            if (r.printJobId === where.printJobId && r.resolved === where.resolved) {
              Object.assign(r, data);
              count++;
            }
          }
          return { count };
        })
      },
      printerDeviceDispatchLease: {
        updateMany: jest.fn(async ({ where, data }) => {
          let count = 0;
          for (const l of leases) {
            if (l.printerDeviceId === where.printerDeviceId && l.jobShortId === where.jobShortId && l.releasedAt === null) {
              Object.assign(l, data);
              count++;
            }
          }
          return { count };
        })
      }
    };
    jest.doMock('../src/utils/prisma', () => resolvePrisma);

    const jobsService = require('../src/modules/jobs/jobs.service');
    const resolved = await jobsService.resolveAmbiguousJob('resolv01', {
      outcome: 'CANCELLED_AFTER_PARTIAL_PRINT',
      reason: 'Customer confirmed two pages printed before jam',
      pagesPrinted: null,
      pagesPrintedUnknown: true
    }, { id: 'admin-1', role: 'SUPERADMIN' });

    expect(resolved.status).toBe('CANCELLED_AFTER_PARTIAL_PRINT');
    expect(openReviews[0].resolved).toBe(true);
    expect(openReviews[0].status).toBe('RESOLVED');
    expect(openReviews[0].resolutionNotes).toContain('CANCELLED_AFTER_PARTIAL_PRINT');
    expect(leases[0].releasedAt).toBeInstanceOf(Date);
  });

  test('5. authorizePrinterDeviceDispatch allows next job when prior job resolved to CANCELLED_AFTER_PARTIAL_PRINT', async () => {
    jest.resetModules();
    process.env.ENABLE_MULTI_PRINTER_DISPATCH = 'true';

    const { authorizePrinterDeviceDispatch } = require('../src/services/printerDeviceJobBinding.service');
    const mockTx = {
      $queryRaw: jest.fn().mockResolvedValue([{ id: 'dev-1' }]),
      printJob: {
        findUnique: jest.fn()
          .mockResolvedValueOnce({
            shortId: 'nextjob1',
            status: 'PRINTING',
            machineId: 'mach-1',
            printerDeviceId: 'dev-1',
            printerWindowsQueueName: 'Epson L6460',
            printerDevice: {
              id: 'dev-1',
              machineId: 'mach-1',
              status: 'ACTIVE',
              approvedAt: new Date(),
              windowsPrinterName: 'Epson L6460'
            }
          })
          .mockResolvedValueOnce({ status: 'CANCELLED_AFTER_PARTIAL_PRINT' })
      },
      printerDeviceDispatchLease: {
        findUnique: jest.fn().mockResolvedValue({
          printerDeviceId: 'dev-1',
          requestId: 'old-req',
          jobShortId: 'partial-old',
          expiresAt: new Date(Date.now() - 10000),
          releasedAt: new Date(Date.now() - 5000)
        }),
        upsert: jest.fn().mockResolvedValue({})
      }
    };
    const mockPrisma = { $transaction: jest.fn(async (cb) => cb(mockTx)) };

    const result = await authorizePrinterDeviceDispatch({
      socket: { userType: 'printer', machineId: 'mach-1', emit: jest.fn() },
      prisma: mockPrisma,
      request: {
        requestId: 'req-next-1',
        jobId: 'nextjob1',
        printerDeviceId: 'dev-1',
        windowsPrinterName: 'Epson L6460'
      }
    });

    expect(result.accepted).toBe(true);
    expect(mockTx.printerDeviceDispatchLease.upsert).toHaveBeenCalled();
  });

  test('6. /api/jobs/:id/resolve-ambiguity and PUT /api/jobs/:id/status align with partial-print outcomes and non-whitespace reason rule', async () => {
    jest.resetModules();

    const job = {
      id: 'job-api-1',
      shortId: 'jobapi01',
      status: 'PRINTING',
      machineId: 'mach-1',
      machine: { id: 'mach-1', companyId: 'comp-1' }
    };
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([{ id: job.id }]),
      printJob: {
        findUnique: jest.fn().mockResolvedValue(job),
        update: jest.fn().mockResolvedValue({ ...job, status: 'CANCELLED_AFTER_PARTIAL_PRINT' })
      },
      printHistory: { create: jest.fn().mockResolvedValue({ id: 'h-1' }) },
      activityLog: { create: jest.fn().mockResolvedValue({ id: 'a-1' }) },
      reconciliationRecord: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) }
    };
    const mockPrisma = {
      printJob: { findUnique: jest.fn().mockResolvedValue(job) },
      $transaction: jest.fn(async (cb) => cb(tx))
    };

    jest.doMock('../src/utils/prisma', () => mockPrisma);
    jest.doMock('../src/middlewares/auth', () => ({
      protect: (req, _res, next) => { req.user = { id: 'super-1', role: 'SUPERADMIN' }; next(); },
      restrictTo: () => (_req, _res, next) => next()
    }));
    jest.doMock('../src/middlewares/readOnlyGuard', () => ({ readOnlyGuard: (_req, _res, next) => next() }));
    jest.doMock('../src/middlewares/session', () => ({ requireSessionOrUser: (_req, _res, next) => next() }));

    const app = express();
    app.use(express.json());
    app.use('/api/jobs', require('../src/modules/jobs/jobs.routes'));
    app.use((err, _req, res, _next) => {
      res.status(err.statusCode || 500).json({ success: false, error: err.message });
    });

    // Whitespace-padded short reason ("a        b") has 10 chars after trim but only 2 non-whitespace chars -> rejected
    const badReasonRes = await request(app)
      .post('/api/jobs/jobapi01/resolve-ambiguity')
      .send({
        outcome: 'CANCELLED_AFTER_PARTIAL_PRINT',
        reason: 'a        b',
        pagesPrinted: null,
        pagesPrintedUnknown: true
      });
    expect(badReasonRes.status).toBe(400);

    // Valid partial print request succeeds on /api/jobs/:id/resolve-ambiguity
    const okRes = await request(app)
      .post('/api/jobs/jobapi01/resolve-ambiguity')
      .send({
        outcome: 'CANCELLED_AFTER_PARTIAL_PRINT',
        reason: 'Paper jam mid-document; customer notified',
        pagesPrinted: null,
        pagesPrintedUnknown: true
      });
    expect(okRes.status).toBe(200);
    expect(okRes.body.job.status).toBe('CANCELLED_AFTER_PARTIAL_PRINT');

    // Valid partial print request also succeeds via PUT /api/jobs/:id/status
    const putRes = await request(app)
      .put('/api/jobs/jobapi01/status')
      .send({
        status: 'CANCELLED_AFTER_PARTIAL_PRINT',
        reason: 'Paper jam mid-document via status endpoint',
        pagesPrinted: null,
        pagesPrintedUnknown: true
      });
    expect(putRes.status).toBe(200);
    expect(putRes.body.job.status).toBe('CANCELLED_AFTER_PARTIAL_PRINT');
  });

  test('7. Real paid ambiguous job rejects simulation print_physical_success and keeps review open, while Event 307 resolves', async () => {
    const ctx = setupSocketHarness({
      currentJob: {
        id: 'job-real-sim-1',
        shortId: 'realsim1',
        status: 'PRINTING',
        cost: 20,
        isTest: false,
        paymentMode: 'CASHFREE_ONLINE',
        machineId: 'mach-1',
        paymentId: 'pay-real-sim-1',
        payment: { id: 'pay-real-sim-1', status: 'SUCCESS', paymentMethod: 'upi', paymentGroup: 'upi' },
        printerDeviceId: null
      },
      printHistoryAmbiguous: { id: 'hist-amb-sim', errorDetails: 'Ambiguous outcome: timeout' },
      openReview: {
        id: 'rec-amb-sim',
        printJobId: 'job-real-sim-1',
        discrepancyType: 'STUCK_PRINT_JOB_REQUIRES_OPERATOR_REVIEW',
        resolved: false
      }
    });

    await ctx.handlers.print_physical_success({ jobId: 'realsim1', mode: 'simulation' });
    await ctx.handlers.print_physical_success({ jobId: 'realsim1', mode: 'simulation', reconciled: true });

    expect(ctx.getJobState().status).toBe('PRINTING');
    expect(ctx.reconciliationRecords[0].resolved).toBe(false);
    expect(ctx.mockPrisma.printJob.updateMany).not.toHaveBeenCalled();
    expect(ctx.mockSocket.emit).not.toHaveBeenCalledWith('ack_job_completed', expect.anything());

    // Non-ambiguous real cash job must also refuse simulation completion without physical printing
    const cashCtx = setupSocketHarness({
      currentJob: {
        id: 'job-cash-sim-1',
        shortId: 'cashsim1',
        status: 'PRINTING',
        cost: 15,
        isTest: false,
        paymentMode: 'CASH_AT_COUNTER',
        machineId: 'mach-1',
        paymentId: 'pay-cash-sim-1',
        payment: { id: 'pay-cash-sim-1', status: 'SUCCESS', paymentMethod: 'cash', paymentGroup: 'cash' },
        printerDeviceId: null
      }
    });
    await cashCtx.handlers.print_physical_success({ jobId: 'cashsim1', mode: 'simulation' });
    expect(cashCtx.getJobState().status).toBe('PRINTING');
    expect(cashCtx.mockPrisma.printJob.updateMany).not.toHaveBeenCalled();
    expect(cashCtx.mockSocket.emit).not.toHaveBeenCalledWith('ack_job_completed', expect.anything());

    // Valid Event 307 completion still resolves the real paid ambiguous job and closes review
    await ctx.handlers.print_physical_success({
      jobId: 'realsim1',
      completionEvidence: 'windows_printservice_event_307',
      wasSeenInQueue: true
    });
    expect(ctx.getJobState().status).toBe('COMPLETED');
    expect(ctx.reconciliationRecords[0].resolved).toBe(true);
    expect(ctx.mockSocket.emit).toHaveBeenCalledWith('ack_job_completed', { jobId: 'realsim1' });
  });

  test('8. Non-simulation journal reconciliation (reconciled: true) resolves ambiguous real paid job and closes review', async () => {
    const ctx = setupSocketHarness({
      currentJob: {
        id: 'job-real-rec-1',
        shortId: 'recpaid1',
        status: 'PRINTING',
        cost: 30,
        isTest: false,
        paymentMode: 'CASHFREE_ONLINE',
        machineId: 'mach-1',
        paymentId: 'pay-real-rec-1',
        payment: { id: 'pay-real-rec-1', status: 'SUCCESS', paymentMethod: 'upi', paymentGroup: 'upi' },
        printerDeviceId: null
      },
      printHistoryAmbiguous: { id: 'hist-amb-rec', errorDetails: 'Ambiguous outcome: reconnect race' },
      openReview: {
        id: 'rec-amb-rec',
        printJobId: 'job-real-rec-1',
        discrepancyType: 'STUCK_PRINT_JOB_REQUIRES_OPERATOR_REVIEW',
        resolved: false
      }
    });

    await ctx.handlers.print_physical_success({
      jobId: 'recpaid1',
      reconciled: true,
      wasSeenInQueue: true
    });
    expect(ctx.getJobState().status).toBe('COMPLETED');
    expect(ctx.reconciliationRecords[0].resolved).toBe(true);
    expect(ctx.mockSocket.emit).toHaveBeenCalledWith('ack_job_completed', { jobId: 'recpaid1' });
  });

  test('9. DEMO_SIMULATION jobs fail closed in non-demo/production env and pass only when Staging demo is permitted', async () => {
    const envKeys = [
      'APP_ENV',
      'ENABLE_DEMO_PAYMENT',
      'RENDER',
      'RENDER_SERVICE_ID',
      'RENDER_SERVICE_NAME',
      'RENDER_GIT_BRANCH'
    ];
    const savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));

    try {
      // 9a: Production environment — stale DEMO_SIMULATION job MUST stay locked in PRINTING with review open
      process.env.APP_ENV = 'production';
      process.env.ENABLE_DEMO_PAYMENT = 'false';
      process.env.RENDER = 'true';
      process.env.RENDER_SERVICE_ID = 'srv-prod-unknown';
      process.env.RENDER_SERVICE_NAME = 'printgo-backend-production';
      process.env.RENDER_GIT_BRANCH = 'main';

      const prodDemoCtx = setupSocketHarness({
        currentJob: {
          id: 'job-stale-demo-prod',
          shortId: 'stldemo1',
          status: 'PRINTING',
          cost: 10,
          isTest: false,
          paymentMode: 'DEMO_SIMULATION',
          machineId: 'mach-1',
          paymentId: 'pay-demo-prod',
          payment: { id: 'pay-demo-prod', status: 'SUCCESS', paymentMethod: 'demo', paymentGroup: 'simulated' },
          printerDeviceId: null
        },
        openReview: {
          id: 'rec-stale-demo',
          printJobId: 'job-stale-demo-prod',
          discrepancyType: 'STUCK_PRINT_JOB_REQUIRES_OPERATOR_REVIEW',
          resolved: false
        }
      });
      await prodDemoCtx.handlers.print_physical_success({ jobId: 'stldemo1', mode: 'simulation' });
      expect(prodDemoCtx.getJobState().status).toBe('PRINTING');
      expect(prodDemoCtx.reconciliationRecords[0].resolved).toBe(false);
      expect(prodDemoCtx.mockPrisma.printJob.updateMany).not.toHaveBeenCalled();
      expect(prodDemoCtx.mockSocket.emit).not.toHaveBeenCalledWith('ack_job_completed', expect.anything());

      // 9b: Authorized Staging environment — DEMO_SIMULATION job completes via simulation mode
      process.env.APP_ENV = 'staging';
      process.env.ENABLE_DEMO_PAYMENT = 'true';
      process.env.RENDER = 'true';
      process.env.RENDER_SERVICE_ID = 'srv-dbqpapon74is73csbc80';
      process.env.RENDER_SERVICE_NAME = 'printgo-backend-staging';
      process.env.RENDER_GIT_BRANCH = 'release/phase4-qr-flow-2026-12-08';

      const stagingDemoCtx = setupSocketHarness({
        currentJob: {
          id: 'job-demo-sim',
          shortId: 'demosim1',
          status: 'PRINTING',
          cost: 10,
          isTest: false,
          paymentMode: 'DEMO_SIMULATION',
          machineId: 'mach-1',
          paymentId: 'pay-demo-1',
          payment: { id: 'pay-demo-1', status: 'SUCCESS', paymentMethod: 'demo', paymentGroup: 'simulated' },
          printerDeviceId: null
        }
      });
      await stagingDemoCtx.handlers.print_physical_success({ jobId: 'demosim1', mode: 'simulation' });
      expect(stagingDemoCtx.getJobState().status).toBe('COMPLETED');
      expect(stagingDemoCtx.mockSocket.emit).toHaveBeenCalledWith('ack_job_completed', { jobId: 'demosim1' });
    } finally {
      for (const k of envKeys) {
        if (savedEnv[k] === undefined) delete process.env[k];
        else process.env[k] = savedEnv[k];
      }
    }
  });

  test('10. isTest=true requires full isAuthorizedAdminDiagnosticTestJob metadata + SUPERADMIN audit marker for simulation completion', async () => {
    // 10a: Bare isTest=true without valid diagnostic snapshot or SUPERADMIN ActivityLog MUST be rejected
    const fakeTestCtx = setupSocketHarness({
      currentJob: {
        id: 'job-fake-test-1',
        shortId: 'faketst1',
        status: 'PRINTING',
        cost: 0,
        isTest: true,
        paymentMode: null,
        machineId: 'mach-1',
        printerDeviceId: 'dev-1',
        printerWindowsQueueName: 'EPSON L6460 Series',
        printerDevice: { id: 'dev-1', windowsPrinterName: 'EPSON L6460 Series', status: 'ACTIVE' },
        customerId: null,
        paymentId: null,
        payment: null,
        color: 'bw',
        duplex: 'single',
        copies: 1,
        pagesToPrint: 1,
        paperSize: 'A4',
        pricingSnapshot: JSON.stringify({ isTest: true, diagnosticType: 'OTHER', nonCommercial: false })
      },
      openReview: {
        id: 'rec-fake-test',
        printJobId: 'job-fake-test-1',
        discrepancyType: 'STUCK_PRINT_JOB_REQUIRES_OPERATOR_REVIEW',
        resolved: false
      },
      activityLogs: []
    });
    await fakeTestCtx.handlers.print_physical_success({
      jobId: 'faketst1',
      mode: 'simulation',
      printerDeviceId: 'dev-1',
      windowsPrinterName: 'EPSON L6460 Series'
    });
    expect(fakeTestCtx.getJobState().status).toBe('PRINTING');
    expect(fakeTestCtx.reconciliationRecords[0].resolved).toBe(false);
    expect(fakeTestCtx.mockPrisma.printJob.updateMany).not.toHaveBeenCalled();

    // 10b: Valid authorized diagnostic test job + SUPERADMIN ActivityLog completes in simulation mode
    const validDiagCtx = setupSocketHarness({
      currentJob: {
        id: 'job-diag-valid-1',
        shortId: 'diagok01',
        status: 'PRINTING',
        cost: 0,
        isTest: true,
        paymentMode: null,
        machineId: 'mach-1',
        printerDeviceId: 'dev-1',
        printerWindowsQueueName: 'EPSON L6460 Series',
        printerDevice: { id: 'dev-1', windowsPrinterName: 'EPSON L6460 Series', status: 'ACTIVE' },
        customerId: null,
        paymentId: null,
        payment: null,
        color: 'bw',
        duplex: 'single',
        copies: 1,
        pagesToPrint: 1,
        paperSize: 'A4',
        pricingSnapshot: JSON.stringify({
          isTest: true,
          diagnosticType: 'ADMIN_PRINTER_DEVICE_TEST_PRINT',
          nonCommercial: true,
          machineId: 'mach-1',
          printerDeviceId: 'dev-1',
          windowsPrinterName: 'EPSON L6460 Series',
          idempotencyKey: 'idem-diag-001'
        })
      },
      activityLogs: [{
        id: 'act-diag-1',
        action: 'ADMIN_TEST_PRINT_CREATED',
        machineId: 'mach-1',
        userId: 'super-1',
        user: { role: 'SUPERADMIN' },
        details: JSON.stringify({
          shortId: 'diagok01',
          printJobId: 'job-diag-valid-1',
          printerDeviceId: 'dev-1',
          windowsPrinterName: 'EPSON L6460 Series',
          idempotencyKey: 'idem-diag-001',
          reason: 'Verify printer queue after USB cable check'
        })
      }]
    });
    await validDiagCtx.handlers.print_physical_success({
      jobId: 'diagok01',
      mode: 'simulation',
      printerDeviceId: 'dev-1',
      windowsPrinterName: 'EPSON L6460 Series'
    });
    expect(validDiagCtx.getJobState().status).toBe('COMPLETED');
    expect(validDiagCtx.printHistories[0].errorDetails).toContain('simulation mode');
    expect(validDiagCtx.mockSocket.emit).toHaveBeenCalledWith('ack_job_completed', { jobId: 'diagok01' });

    // 10c: Commercial sandbox job (isTest=true, CASHFREE_ONLINE, cost=1, paymentId set) cannot use simulation
    const sandboxCommercialCtx = setupSocketHarness({
      currentJob: {
        id: 'job-sbx-comm',
        shortId: 'sbxcomm1',
        status: 'PRINTING',
        cost: 1,
        isTest: true,
        paymentMode: 'CASHFREE_ONLINE',
        machineId: 'mach-1',
        paymentId: 'pay-sbx-1',
        payment: { id: 'pay-sbx-1', status: 'SUCCESS', paymentMethod: 'upi', paymentGroup: 'upi' },
        printerDeviceId: null
      }
    });
    await sandboxCommercialCtx.handlers.print_physical_success({ jobId: 'sbxcomm1', mode: 'simulation' });
    expect(sandboxCommercialCtx.getJobState().status).toBe('PRINTING');
    expect(sandboxCommercialCtx.mockPrisma.printJob.updateMany).not.toHaveBeenCalled();
  });

  test('11. Reconnect reconciliation preserves simulation mode and cannot bypass backend guards on commercial or unauthorized test jobs', async () => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const JobJournal = require('../../printer-agent/src/journal');
    const { processReconcileActiveJobs } = require('../../printer-agent/src/reconnectReconciliation');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'up03-e2e-rec-'));
    try {
      const journal = new JobJournal(path.join(tmpDir, 'jobs.journal.json'), {
        isProvisioning: true,
        checkKeys: false,
        checkSecret: false
      });
      journal.recordCompleted('recpaid2', { mode: 'simulation' });

      const paidCtx = setupSocketHarness({
        currentJob: {
          id: 'job-rec-sim-paid',
          shortId: 'recpaid2',
          status: 'PRINTING',
          cost: 25,
          isTest: false,
          paymentMode: 'CASHFREE_ONLINE',
          machineId: 'mach-1',
          paymentId: 'pay-rec-sim-2',
          payment: { id: 'pay-rec-sim-2', status: 'SUCCESS', paymentMethod: 'upi', paymentGroup: 'upi' },
          printerDeviceId: null
        },
        openReview: {
          id: 'rec-sim-bypass',
          printJobId: 'job-rec-sim-paid',
          discrepancyType: 'STUCK_PRINT_JOB_REQUIRES_OPERATOR_REVIEW',
          resolved: false
        }
      });

      const forwardedEvents = [];
      const agentSocket = { emit: (ev, payload) => forwardedEvents.push({ ev, payload }) };
      processReconcileActiveJobs({
        requestId: 'req-rec-sim-e2e',
        jobIds: ['recpaid2'],
        journal,
        socket: agentSocket,
        isJobActive: () => false
      });

      expect(forwardedEvents).toHaveLength(1);
      expect(forwardedEvents[0].ev).toBe('print_physical_success');
      expect(forwardedEvents[0].payload).toMatchObject({
        jobId: 'recpaid2',
        reconciled: true,
        mode: 'simulation'
      });

      await paidCtx.handlers.print_physical_success(forwardedEvents[0].payload);
      expect(paidCtx.getJobState().status).toBe('PRINTING');
      expect(paidCtx.reconciliationRecords[0].resolved).toBe(false);
      expect(paidCtx.mockPrisma.printJob.updateMany).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
