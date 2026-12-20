'use strict';

/**
 * UP-02 Stranded WAITING Job Periodic Reconciliation Tests
 *
 * Covers:
 * 1. Periodic reconciliation finds and recovers a stranded WAITING job.
 * 2. Redis-disabled configuration performs safe fallback reconciliation, while
 *    Redis-required mode reconciles eligibility without bypassing durable dispatch.
 * 3. Overlapping timer / concurrent sweep executions are prevented.
 * 4. Already PRINTING (and terminal) jobs are never dispatched again.
 * 5. Refund, ambiguity review, attempt-cap, and legacy safeguards remain intact.
 * 6. Timer / sweep errors are logged and isolated without crashing the worker.
 * 7. Shutdown (closeQueueService) clears the periodic timer cleanly.
 */

const flushMicrotasks = async (cycles = 8) => {
  for (let i = 0; i < cycles; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
};

const createInMemoryReconciliationEnv = (options = {}) => {
  const jobs = options.jobs || [];
  const payments = options.payments || new Map();
  const refunds = options.refunds || [];
  const reviews = options.reviews || [];
  const activityLogs = [];
  const printHistories = [];
  const emittedEvents = [];

  const mockIo = {
    to: jest.fn((room) => ({
      emit: jest.fn((event, payload) => {
        emittedEvents.push({ room, event, payload });
      })
    })),
    emit: jest.fn((event, payload) => {
      emittedEvents.push({ room: null, event, payload });
    })
  };

  const findJob = (where = {}) => {
    return jobs.find((j) => {
      if (where.shortId && j.shortId !== where.shortId) return false;
      if (where.id && j.id !== where.id) return false;
      return true;
    }) || null;
  };

  const mockPrisma = {
    $executeRawUnsafe: jest.fn().mockResolvedValue(1),
    $transaction: jest.fn(async (cb) => cb(mockPrisma)),
    printJob: {
      findMany: jest.fn(async ({ where } = {}) => {
        return jobs
          .filter((j) => {
            if (!where) return true;
            if (typeof where.status === 'string' && j.status !== where.status) return false;
            if (where.status?.in && !where.status.in.includes(j.status)) return false;
            if (where.updatedAt?.lt && !(j.updatedAt < where.updatedAt.lt)) return false;
            if (where.createdAt?.lt && !(j.createdAt < where.createdAt.lt)) return false;
            if (where.legacyAttemptsUnknown === false && j.legacyAttemptsUnknown) return false;
            if (where.printAttempts?.lt !== undefined && (j.printAttempts || 0) >= where.printAttempts.lt) return false;
            if (where.paymentId === null && j.paymentId !== null) return false;
            if (where.isTest === false && j.isTest !== false) return false;
            if (where.document?.filename?.not !== undefined && j.document?.filename === where.document.filename.not) return false;
            return true;
          })
          .map((j) => ({
            ...j,
            payment: j.paymentId ? (payments.get(j.paymentId) || null) : null
          }));
      }),
      findUnique: jest.fn(async ({ where } = {}) => {
        const job = findJob(where);
        if (!job) return null;
        return {
          ...job,
          payment: job.paymentId ? (payments.get(job.paymentId) || null) : null
        };
      }),
      updateMany: jest.fn(async ({ where, data }) => {
        const job = findJob(where);
        if (!job) return { count: 0 };
        if (where.status && job.status !== where.status) return { count: 0 };
        if (where.printerDeviceId !== undefined && (job.printerDeviceId || null) !== where.printerDeviceId) return { count: 0 };
        if (where.legacyAttemptsUnknown === false && job.legacyAttemptsUnknown) return { count: 0 };
        if (where.printAttempts?.lt !== undefined && (job.printAttempts || 0) >= where.printAttempts.lt) return { count: 0 };

        if (data.status !== undefined) job.status = data.status;
        if (data.reservedForRetry !== undefined) job.reservedForRetry = data.reservedForRetry;
        if (data.printAttempts?.increment) {
          job.printAttempts = (job.printAttempts || 0) + data.printAttempts.increment;
        }
        job.updatedAt = new Date();
        return { count: 1 };
      }),
      update: jest.fn(async ({ where, data }) => {
        const job = findJob(where);
        if (!job) throw new Error('PrintJob not found');
        Object.assign(job, data);
        return { ...job };
      }),
      count: jest.fn().mockResolvedValue(0)
    },
    payment: {
      findUnique: jest.fn(async ({ where }) => {
        const p = payments.get(where.id);
        return p ? { ...p } : null;
      }),
      updateMany: jest.fn(async ({ where, data }) => {
        const p = payments.get(where.id);
        if (!p) return { count: 0 };
        if (where.status && p.status !== where.status) return { count: 0 };
        if (where.legacyAttemptsUnknown === false && p.legacyAttemptsUnknown) return { count: 0 };
        if (where.authorizedPrintAttempts?.lt !== undefined && (p.authorizedPrintAttempts || 0) >= where.authorizedPrintAttempts.lt) {
          return { count: 0 };
        }
        if (data.authorizedPrintAttempts?.increment) {
          p.authorizedPrintAttempts = (p.authorizedPrintAttempts || 0) + data.authorizedPrintAttempts.increment;
        }
        return { count: 1 };
      })
    },
    refund: {
      findFirst: jest.fn(async ({ where } = {}) => {
        return refunds.find((r) => {
          if (where.paymentId && r.paymentId !== where.paymentId) return false;
          if (where.status?.in && !where.status.in.includes(r.status)) return false;
          return true;
        }) || null;
      })
    },
    reconciliationRecord: {
      findFirst: jest.fn(async ({ where } = {}) => {
        return reviews.find((r) => {
          if (where.printJobId && r.printJobId !== where.printJobId) return false;
          if (where.resolved !== undefined && Boolean(r.resolved) !== where.resolved) return false;
          if (where.discrepancyType && r.discrepancyType !== where.discrepancyType) return false;
          return true;
        }) || null;
      }),
      create: jest.fn(async ({ data }) => {
        const rec = { id: `rec-${reviews.length + 1}`, resolved: false, ...data };
        reviews.push(rec);
        return rec;
      })
    },
    activityLog: {
      create: jest.fn(async ({ data }) => {
        activityLogs.push(data);
        return { id: `act-${activityLogs.length}`, ...data };
      })
    },
    printHistory: {
      create: jest.fn(async ({ data }) => {
        printHistories.push(data);
        return { id: `hist-${printHistories.length}`, ...data };
      })
    }
  };

  return { mockPrisma, mockIo, emittedEvents, activityLogs, printHistories };
};

describe('UP-02 Stranded WAITING Job Periodic Reconciliation', () => {
  const originalQueueRedisRequired = process.env.QUEUE_REDIS_REQUIRED;
  let loadedQueueService = null;

  const loadQueueServiceWithEnv = ({ mockPrisma, connection = null, redisRequired = 'false', bullmqMock = null }) => {
    jest.resetModules();
    process.env.QUEUE_REDIS_REQUIRED = redisRequired;
    jest.doMock('../src/utils/prisma', () => mockPrisma);
    jest.doMock('../src/services/redisClient', () => ({ connection }));
    jest.doMock('../src/utils/storage', () => ({ deleteFile: jest.fn().mockResolvedValue(true) }));
    if (bullmqMock) {
      jest.doMock('bullmq', () => bullmqMock);
    }
    loadedQueueService = require('../src/services/queueService');
    return loadedQueueService;
  };

  afterEach(async () => {
    if (loadedQueueService) {
      await loadedQueueService.closeQueueService();
      loadedQueueService = null;
    }
    if (originalQueueRedisRequired === undefined) {
      delete process.env.QUEUE_REDIS_REQUIRED;
    } else {
      process.env.QUEUE_REDIS_REQUIRED = originalQueueRedisRequired;
    }
    jest.useRealTimers();
    jest.resetModules();
  });

  test('1. Periodic timer sweep finds and recovers a stranded WAITING job without duplicate timers', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    const oldUpdatedAt = new Date(Date.now() - 120000);
    const payments = new Map([
      ['pay-1', { id: 'pay-1', status: 'SUCCESS', authorizedPrintAttempts: 0, legacyAttemptsUnknown: false }]
    ]);
    const jobs = [
      {
        id: 'job-uuid-1',
        shortId: 'STRAND01',
        status: 'WAITING',
        machineId: 'mach-1',
        printerDeviceId: null,
        paymentId: 'pay-1',
        cost: 20,
        isTest: false,
        printAttempts: 0,
        legacyAttemptsUnknown: false,
        reservedForRetry: false,
        updatedAt: oldUpdatedAt,
        createdAt: oldUpdatedAt,
        document: { id: 'doc-1', filename: 'uploads/doc1.pdf', originalName: 'doc1.pdf' }
      }
    ];

    const env = createInMemoryReconciliationEnv({ jobs, payments });
    const mockQueue = {
      waitUntilReady: jest.fn().mockResolvedValue(),
      getJob: jest.fn().mockResolvedValue(null),
      add: jest.fn(async (_name, data, opts) => ({
        id: opts.jobId,
        data,
        getState: jest.fn().mockResolvedValue('waiting')
      })),
      close: jest.fn().mockResolvedValue()
    };
    const mockWorker = {
      waitUntilReady: jest.fn().mockResolvedValue(),
      isRunning: jest.fn().mockReturnValue(true),
      close: jest.fn().mockResolvedValue(),
      on: jest.fn()
    };
    const queueService = loadQueueServiceWithEnv({
      mockPrisma: env.mockPrisma,
      connection: { status: 'ready' },
      bullmqMock: {
        Queue: jest.fn(() => mockQueue),
        Worker: jest.fn(() => mockWorker)
      }
    });

    await queueService.initWorker(env.mockIo);
    await flushMicrotasks();

    // First run occurred at startup and enqueued STRAND01 once. Now create a second job stranded after startup.
    expect(mockQueue.add).toHaveBeenCalledTimes(1);
    jobs.push({
      id: 'job-uuid-2',
      shortId: 'STRAND02',
      status: 'WAITING',
      machineId: 'mach-1',
      printerDeviceId: null,
      paymentId: 'pay-2',
      cost: 25,
      isTest: false,
      printAttempts: 0,
      legacyAttemptsUnknown: false,
      reservedForRetry: false,
      updatedAt: new Date(Date.now() - 120000),
      createdAt: new Date(Date.now() - 120000),
      document: { id: 'doc-2', filename: 'uploads/doc2.pdf', originalName: 'doc2.pdf' }
    });
    payments.set('pay-2', { id: 'pay-2', status: 'SUCCESS', authorizedPrintAttempts: 0, legacyAttemptsUnknown: false });

    // Calling initWorker again must not register a duplicate interval timer.
    await queueService.initWorker(env.mockIo);
    expect(queueService._getMaintenanceTimerStateForTesting().intervalMs).toBe(15 * 60 * 1000);

    jest.advanceTimersByTime(15 * 60 * 1000);
    await flushMicrotasks();

    expect(mockQueue.add).toHaveBeenCalledWith(
      'printJob',
      { shortId: 'STRAND02', isAuthorizedRetry: false },
      expect.objectContaining({ jobId: 'print_STRAND02', attempts: 1 })
    );
  });

  test('2. Redis-disabled fallback reconciles periodically, and Redis-required unavailable mode defers dispatch safely', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    const oldUpdatedAt = new Date(Date.now() - 120000);

    // Part A: Redis disabled (QUEUE_REDIS_REQUIRED=false) -> initWorker returns null, yet timer sweep still reconciles
    const paymentsA = new Map([
      ['pay-a', { id: 'pay-a', status: 'SUCCESS', authorizedPrintAttempts: 0, legacyAttemptsUnknown: false }]
    ]);
    const jobsA = [
      {
        id: 'job-a',
        shortId: 'NOREDIS1',
        status: 'WAITING',
        machineId: 'mach-a',
        printerDeviceId: null,
        paymentId: 'pay-a',
        cost: 15,
        isTest: false,
        printAttempts: 0,
        legacyAttemptsUnknown: false,
        reservedForRetry: false,
        updatedAt: oldUpdatedAt,
        createdAt: oldUpdatedAt,
        document: { id: 'doc-a', filename: 'uploads/doc-a.pdf', originalName: 'a.pdf' }
      }
    ];
    const envA = createInMemoryReconciliationEnv({ jobs: jobsA, payments: paymentsA });
    const serviceNoRedis = loadQueueServiceWithEnv({
      mockPrisma: envA.mockPrisma,
      connection: null,
      redisRequired: 'false'
    });

    const workerResult = await serviceNoRedis.initWorker(envA.mockIo);
    expect(workerResult).toBeNull();

    jest.advanceTimersByTime(15 * 60 * 1000);
    await flushMicrotasks();

    expect(jobsA[0].status).toBe('PRINTING');
    expect(jobsA[0].printAttempts).toBe(1);
    expect(envA.emittedEvents.some((e) => e.event === 'physical_print_job' && e.payload.jobId === 'NOREDIS1')).toBe(true);

    await serviceNoRedis.closeQueueService();
  });

  test('2b. Redis-required runtime queue outage distinguishes reconciliation from dispatch and refuses in-memory fallback', async () => {
    const oldUpdatedAt = new Date(Date.now() - 120000);
    const payments = new Map([
      ['pay-rq', { id: 'pay-rq', status: 'SUCCESS', authorizedPrintAttempts: 0, legacyAttemptsUnknown: false }]
    ]);
    const jobs = [
      {
        id: 'job-rq',
        shortId: 'DEFER01',
        status: 'WAITING',
        machineId: 'mach-rq',
        printerDeviceId: null,
        paymentId: 'pay-rq',
        cost: 15,
        isTest: false,
        printAttempts: 0,
        legacyAttemptsUnknown: false,
        reservedForRetry: false,
        updatedAt: oldUpdatedAt,
        createdAt: oldUpdatedAt,
        document: { id: 'doc-rq', filename: 'uploads/doc-rq.pdf', originalName: 'rq.pdf' }
      }
    ];
    const env = createInMemoryReconciliationEnv({ jobs, payments });
    const mockQueue = {
      waitUntilReady: jest.fn().mockResolvedValue(),
      close: jest.fn().mockResolvedValue()
    };
    const queueService = loadQueueServiceWithEnv({
      mockPrisma: env.mockPrisma,
      connection: { status: 'ready' },
      redisRequired: 'true',
      bullmqMock: {
        Queue: jest.fn(() => mockQueue),
        Worker: jest.fn(() => ({ waitUntilReady: jest.fn().mockResolvedValue(), close: jest.fn().mockResolvedValue(), on: jest.fn() }))
      }
    });

    // Simulate queue becoming unavailable while QUEUE_REDIS_REQUIRED=true
    queueService._setQueueForTesting(null, false, env.mockIo);

    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const summary = await queueService.reconcileStrandedWaitingJobs({ io: env.mockIo });
      expect(summary.scannedCount).toBe(1);
      expect(summary.deferredDispatchCount).toBe(1);
      expect(summary.dispatchedCount).toBe(0);
      expect(summary.queuedCount).toBe(0);
      expect(jobs[0].status).toBe('WAITING');
      expect(env.emittedEvents).toHaveLength(0);
      expect(env.mockPrisma.printJob.updateMany).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });

  test('3. Overlapping timer sweeps and concurrent reconcileStrandedWaitingJobs invocations are prevented', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    const env = createInMemoryReconciliationEnv();
    let releaseFindMany;
    const blockedFindMany = new Promise((resolve) => {
      releaseFindMany = resolve;
    });
    // First cleanupAbandonedJobs query stalls inside the first maintenance sweep
    env.mockPrisma.printJob.findMany.mockImplementationOnce(() => blockedFindMany);

    const queueService = loadQueueServiceWithEnv({
      mockPrisma: env.mockPrisma,
      connection: null,
      redisRequired: 'false'
    });
    await queueService.initWorker(env.mockIo);

    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      // Tick 1 starts sweep and blocks on cleanupAbandonedJobs
      jest.advanceTimersByTime(15 * 60 * 1000);
      await flushMicrotasks(4);
      expect(queueService._getMaintenanceTimerStateForTesting().maintenanceSweepInFlight).toBe(true);

      // Tick 2 while Tick 1 is still in flight must skip instead of overlapping
      jest.advanceTimersByTime(15 * 60 * 1000);
      await flushMicrotasks(4);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Skipping overlapping periodic maintenance sweep'));

      // Direct overlapping runMaintenanceSweep call also skips
      const overlapRes = await queueService.runMaintenanceSweep({ io: env.mockIo });
      expect(overlapRes).toEqual({ skipped: true, reason: 'MAINTENANCE_SWEEP_IN_PROGRESS' });

      releaseFindMany([]);
      await flushMicrotasks();
      expect(queueService._getMaintenanceTimerStateForTesting().maintenanceSweepInFlight).toBe(false);

      // Also verify direct concurrent reconcileStrandedWaitingJobs skips overlap
      let releaseWaitQuery;
      env.mockPrisma.printJob.findMany.mockImplementationOnce(() => new Promise((r) => { releaseWaitQuery = r; }));
      const p1 = queueService.reconcileStrandedWaitingJobs({ io: env.mockIo });
      await flushMicrotasks(2);
      const p2 = await queueService.reconcileStrandedWaitingJobs({ io: env.mockIo });
      expect(p2.skippedConcurrentRun).toBe(true);
      releaseWaitQuery([]);
      await p1;
    } finally {
      warnSpy.mockRestore();
    }
  });

  test('4. Already PRINTING, COMPLETED, and FAILED jobs are never dispatched again', async () => {
    const oldUpdatedAt = new Date(Date.now() - 120000);
    const payments = new Map([
      ['pay-prt', { id: 'pay-prt', status: 'SUCCESS', authorizedPrintAttempts: 1, legacyAttemptsUnknown: false }],
      ['pay-cmp', { id: 'pay-cmp', status: 'SUCCESS', authorizedPrintAttempts: 1, legacyAttemptsUnknown: false }],
      ['pay-fld', { id: 'pay-fld', status: 'SUCCESS', authorizedPrintAttempts: 1, legacyAttemptsUnknown: false }]
    ]);
    const jobs = [
      {
        id: 'job-printing',
        shortId: 'PRT0001',
        status: 'PRINTING',
        machineId: 'mach-1',
        paymentId: 'pay-prt',
        cost: 10,
        isTest: false,
        printAttempts: 1,
        legacyAttemptsUnknown: false,
        updatedAt: oldUpdatedAt,
        createdAt: oldUpdatedAt,
        document: { id: 'doc-p', filename: 'uploads/p.pdf', originalName: 'p.pdf' }
      },
      {
        id: 'job-completed',
        shortId: 'CMP0001',
        status: 'COMPLETED',
        machineId: 'mach-1',
        paymentId: 'pay-cmp',
        cost: 10,
        isTest: false,
        printAttempts: 1,
        legacyAttemptsUnknown: false,
        updatedAt: oldUpdatedAt,
        createdAt: oldUpdatedAt,
        document: { id: 'doc-c', filename: 'uploads/c.pdf', originalName: 'c.pdf' }
      },
      {
        id: 'job-failed',
        shortId: 'FLD0001',
        status: 'FAILED',
        machineId: 'mach-1',
        paymentId: 'pay-fld',
        cost: 10,
        isTest: false,
        printAttempts: 1,
        legacyAttemptsUnknown: false,
        updatedAt: oldUpdatedAt,
        createdAt: oldUpdatedAt,
        document: { id: 'doc-f', filename: 'uploads/f.pdf', originalName: 'f.pdf' }
      }
    ];

    const env = createInMemoryReconciliationEnv({ jobs, payments });
    const queueService = loadQueueServiceWithEnv({ mockPrisma: env.mockPrisma, connection: null });
    await queueService.initWorker(env.mockIo);

    const summary = await queueService.reconcileStrandedWaitingJobs({ io: env.mockIo });
    expect(summary.scannedCount).toBe(0);
    expect(summary.dispatchedCount).toBe(0);
    expect(env.emittedEvents).toHaveLength(0);

    // Defensive check even if a non-WAITING row slips past DB filter
    env.mockPrisma.printJob.findMany.mockResolvedValueOnce([{ ...jobs[0] }]);
    const defensiveSummary = await queueService.reconcileStrandedWaitingJobs({ io: env.mockIo });
    expect(defensiveSummary.scannedCount).toBe(1);
    expect(defensiveSummary.skippedCount).toBe(1);
    expect(defensiveSummary.dispatchedCount).toBe(0);
    expect(env.mockPrisma.printJob.updateMany).not.toHaveBeenCalled();
  });

  test('5. Active refund, open operator-review ambiguity, legacy, and attempt-cap safeguards block dispatch', async () => {
    const oldUpdatedAt = new Date(Date.now() - 120000);
    const payments = new Map([
      ['pay-ref', { id: 'pay-ref', status: 'SUCCESS', authorizedPrintAttempts: 1, legacyAttemptsUnknown: false }],
      ['pay-amb', { id: 'pay-amb', status: 'SUCCESS', authorizedPrintAttempts: 1, legacyAttemptsUnknown: false }],
      ['pay-max', { id: 'pay-max', status: 'SUCCESS', authorizedPrintAttempts: 3, legacyAttemptsUnknown: false }],
      ['pay-leg', { id: 'pay-leg', status: 'SUCCESS', authorizedPrintAttempts: 1, legacyAttemptsUnknown: true }]
    ]);
    const jobs = [
      {
        id: 'job-ref',
        shortId: 'REFBLK1',
        status: 'WAITING',
        machineId: 'm1',
        paymentId: 'pay-ref',
        cost: 20,
        isTest: false,
        printAttempts: 1,
        legacyAttemptsUnknown: false,
        reservedForRetry: false,
        updatedAt: oldUpdatedAt,
        createdAt: oldUpdatedAt,
        document: { id: 'd1', filename: 'uploads/1.pdf', originalName: '1.pdf' }
      },
      {
        id: 'job-amb',
        shortId: 'AMBBLK1',
        status: 'WAITING',
        machineId: 'm1',
        paymentId: 'pay-amb',
        cost: 20,
        isTest: false,
        printAttempts: 1,
        legacyAttemptsUnknown: false,
        reservedForRetry: false,
        updatedAt: oldUpdatedAt,
        createdAt: oldUpdatedAt,
        document: { id: 'd2', filename: 'uploads/2.pdf', originalName: '2.pdf' }
      },
      {
        id: 'job-max',
        shortId: 'MAXBLK1',
        status: 'WAITING',
        machineId: 'm1',
        paymentId: 'pay-max',
        cost: 20,
        isTest: false,
        printAttempts: 2,
        legacyAttemptsUnknown: false,
        reservedForRetry: false,
        updatedAt: oldUpdatedAt,
        createdAt: oldUpdatedAt,
        document: { id: 'd3', filename: 'uploads/3.pdf', originalName: '3.pdf' }
      },
      {
        id: 'job-leg',
        shortId: 'LEGBLK1',
        status: 'WAITING',
        machineId: 'm1',
        paymentId: 'pay-leg',
        cost: 20,
        isTest: false,
        printAttempts: 1,
        legacyAttemptsUnknown: false,
        reservedForRetry: false,
        updatedAt: oldUpdatedAt,
        createdAt: oldUpdatedAt,
        document: { id: 'd4', filename: 'uploads/4.pdf', originalName: '4.pdf' }
      }
    ];
    const refunds = [{ id: 'rf-1', paymentId: 'pay-ref', status: 'PROCESSING' }];
    const reviews = [{ id: 'rev-1', printJobId: 'job-amb', resolved: false }];

    const env = createInMemoryReconciliationEnv({ jobs, payments, refunds, reviews });
    const queueService = loadQueueServiceWithEnv({ mockPrisma: env.mockPrisma, connection: null });
    await queueService.initWorker(env.mockIo);

    const summary = await queueService.reconcileStrandedWaitingJobs({ io: env.mockIo });
    expect(summary.scannedCount).toBe(4);
    expect(summary.skippedCount).toBe(4);
    expect(summary.dispatchedCount).toBe(0);
    expect(summary.queuedCount).toBe(0);
    expect(env.emittedEvents).toHaveLength(0);
  });

  test('6. Errors inside periodic maintenance steps are logged and isolated without crashing or wedging future ticks', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    const oldUpdatedAt = new Date(Date.now() - 120000);
    const payments = new Map([
      ['pay-ok', { id: 'pay-ok', status: 'SUCCESS', authorizedPrintAttempts: 0, legacyAttemptsUnknown: false }]
    ]);
    const jobs = [
      {
        id: 'job-ok',
        shortId: 'RECOVER1',
        status: 'WAITING',
        machineId: 'mach-ok',
        printerDeviceId: null,
        paymentId: 'pay-ok',
        cost: 10,
        isTest: false,
        printAttempts: 0,
        legacyAttemptsUnknown: false,
        reservedForRetry: false,
        updatedAt: oldUpdatedAt,
        createdAt: oldUpdatedAt,
        document: { id: 'doc-ok', filename: 'uploads/ok.pdf', originalName: 'ok.pdf' }
      }
    ];
    const env = createInMemoryReconciliationEnv({ jobs, payments });
    const baseFindMany = env.mockPrisma.printJob.findMany.getMockImplementation();
    // Simulate DB outage on first cleanup step and stranded reconcile query during first tick
    env.mockPrisma.printJob.findMany
      .mockRejectedValueOnce(new Error('DB transient error in cleanup'))
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new Error('DB transient error in reconcile'));

    const queueService = loadQueueServiceWithEnv({ mockPrisma: env.mockPrisma, connection: null });
    await queueService.initWorker(env.mockIo);

    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      jest.advanceTimersByTime(15 * 60 * 1000);
      await flushMicrotasks();

      expect(errSpy).toHaveBeenCalledWith(
        expect.stringContaining('[MAINTENANCE_SWEEP] cleanupAbandonedJobs failed:'),
        'DB transient error in cleanup'
      );
      expect(errSpy).toHaveBeenCalledWith(
        expect.stringContaining('[STRANDED_JOB_RECONCILER] Periodic stranded WAITING sweep failed:'),
        'DB transient error in reconcile'
      );
      expect(queueService._getMaintenanceTimerStateForTesting().maintenanceSweepInFlight).toBe(false);
      expect(jobs[0].status).toBe('WAITING');

      // Second tick recovers cleanly using restored DB query
      env.mockPrisma.printJob.findMany.mockImplementation(baseFindMany);
      jest.advanceTimersByTime(15 * 60 * 1000);
      await flushMicrotasks();

      expect(jobs[0].status).toBe('PRINTING');
      expect(env.emittedEvents.some((e) => e.event === 'physical_print_job' && e.payload.jobId === 'RECOVER1')).toBe(true);
    } finally {
      errSpy.mockRestore();
    }
  });

  test('7. Shutdown (closeQueueService) clears the periodic timer and stops future sweeps', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    const env = createInMemoryReconciliationEnv();
    const queueService = loadQueueServiceWithEnv({ mockPrisma: env.mockPrisma, connection: null });

    expect(queueService._getMaintenanceTimerStateForTesting().timerActive).toBe(true);

    await queueService.closeQueueService();
    expect(queueService._getMaintenanceTimerStateForTesting().timerActive).toBe(false);

    env.mockPrisma.printJob.findMany.mockClear();
    jest.advanceTimersByTime(30 * 60 * 1000);
    await flushMicrotasks();

    expect(env.mockPrisma.printJob.findMany).not.toHaveBeenCalled();
  });
});
