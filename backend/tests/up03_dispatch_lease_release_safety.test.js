'use strict';

/**
 * UP-02 / UP-03 PrinterDeviceDispatchLease Release Safety Tests
 *
 * Covers:
 * 1. Successful completion (print_physical_success) releases the matching lease.
 * 2. Definite failure (print_spooler_error / non-partial print_physical_error) releases the matching lease.
 * 3. Ambiguous outcomes (print_physical_ambiguous / physical jam/partial error / rejected simulation)
 *    do NOT release the active lease prematurely.
 * 4. Partial print lifecycle: Agent partial error preserves lease lock until Admin resolves
 *    to CANCELLED_AFTER_PARTIAL_PRINT (which releases the lease and permits Admin actions).
 * 5. Duplicate completion and missing/already-released leases behave idempotently.
 * 6. Cross-printer isolation: releasing Printer A's lease never releases Printer B's lease,
 *    nor another job's lease on Printer A.
 * 7. Database lease-release failure inside the transaction rolls back status and never reports
 *    completion/acknowledgment or triggers refunds falsely.
 */

const createStatefulLeaseEnv = (options = {}) => {
  let jobs = (options.jobs || []).map((j) => ({ ...j }));
  let leases = (options.leases || []).map((l) => ({ ...l }));
  let printHistories = (options.printHistories || []).map((h) => ({ ...h }));
  let refunds = (options.refunds || []).map((r) => ({ ...r }));
  let reviews = (options.reviews || []).map((r) => ({ ...r }));
  let activityLogs = [];

  const matchJob = (job, where = {}) => {
    if (where.id && job.id !== where.id) return false;
    if (where.shortId && job.shortId !== where.shortId) return false;
    if (where.machineId && job.machineId !== where.machineId) return false;
    if (where.status && job.status !== where.status) return false;
    return true;
  };

  const makeClient = (leaseHook = null) => ({
    $queryRaw: jest.fn().mockResolvedValue([]),
    printJob: {
      findMany: jest.fn(async () => []),
      findUnique: jest.fn(async ({ where } = {}) => {
        const job = jobs.find((j) => matchJob(j, where));
        return job ? { ...job } : null;
      }),
      updateMany: jest.fn(async ({ where, data }) => {
        let count = 0;
        for (const job of jobs) {
          if (matchJob(job, where)) {
            Object.assign(job, data);
            count += 1;
          }
        }
        return { count };
      }),
      update: jest.fn(async ({ where, data }) => {
        const job = jobs.find((j) => matchJob(j, where));
        if (!job) throw new Error('PrintJob not found');
        Object.assign(job, data);
        return { ...job };
      })
    },
    printerDevice: {
      findUnique: jest.fn(async ({ where }) => {
        const job = jobs.find((j) => j.printerDeviceId === where.id);
        return job?.printerDevice
          ? { id: where.id, machineId: job.machineId, ...job.printerDevice, machine: job.machine }
          : null;
      })
    },
    printerDeviceDispatchLease: {
      findUnique: jest.fn(async ({ where }) => {
        const lease = leases.find((l) => l.printerDeviceId === where.printerDeviceId);
        return lease ? { ...lease } : null;
      }),
      update: jest.fn(async ({ where, data }) => {
        const lease = leases.find((l) => l.printerDeviceId === where.printerDeviceId);
        if (!lease) throw new Error('Lease not found');
        Object.assign(lease, data);
        return { ...lease };
      }),
      updateMany: jest.fn(async ({ where, data }) => {
        if (typeof leaseHook === 'function') {
          await leaseHook({ where, data });
        }
        let count = 0;
        for (const lease of leases) {
          if (where.printerDeviceId && lease.printerDeviceId !== where.printerDeviceId) continue;
          if (where.jobShortId && lease.jobShortId !== where.jobShortId) continue;
          if (where.requestId && lease.requestId !== where.requestId) continue;
          if (where.releasedAt === null && lease.releasedAt !== null) continue;
          Object.assign(lease, data);
          count += 1;
        }
        return { count };
      })
    },
    printHistory: {
      findFirst: jest.fn(async ({ where } = {}) => {
        const matchesClause = (h, clause) => {
          if (clause.errorDetails?.startsWith) {
            return String(h.errorDetails || '').startsWith(clause.errorDetails.startsWith);
          }
          if (clause.success !== undefined) return Boolean(h.success) === clause.success;
          if (clause.pagesPrintedUnknown !== undefined) return Boolean(h.pagesPrintedUnknown) === clause.pagesPrintedUnknown;
          return true;
        };
        return printHistories.find((h) => {
          if (where.printJobId && h.printJobId !== where.printJobId) return false;
          if (where.errorDetails?.startsWith && !String(h.errorDetails || '').startsWith(where.errorDetails.startsWith)) {
            return false;
          }
          if (Array.isArray(where.OR) && !where.OR.some((clause) => matchesClause(h, clause))) {
            return false;
          }
          return true;
        }) || null;
      }),
      create: jest.fn(async ({ data }) => {
        const rec = { id: `hist-${printHistories.length + 1}`, ...data };
        printHistories.push(rec);
        return rec;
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
          if (where.discrepancyType && r.discrepancyType !== where.discrepancyType) return false;
          if (where.resolved !== undefined && Boolean(r.resolved) !== where.resolved) return false;
          return true;
        }) || null;
      }),
      create: jest.fn(async ({ data }) => {
        const rec = { id: `rev-${reviews.length + 1}`, resolved: false, ...data };
        reviews.push(rec);
        return rec;
      }),
      updateMany: jest.fn(async ({ where, data }) => {
        let count = 0;
        for (const r of reviews) {
          if (where.printJobId && r.printJobId !== where.printJobId) continue;
          if (where.discrepancyType && r.discrepancyType !== where.discrepancyType) continue;
          if (where.resolved !== undefined && Boolean(r.resolved) !== where.resolved) continue;
          Object.assign(r, data);
          count += 1;
        }
        return { count };
      })
    },
    activityLog: {
      create: jest.fn(async ({ data }) => {
        const rec = { id: `act-${activityLogs.length + 1}`, ...data };
        activityLogs.push(rec);
        return rec;
      })
    }
  });

  let nextLeaseHook = null;
  const baseClient = makeClient();
  const mockPrisma = {
    ...baseClient,
    setNextLeaseUpdateHook: (fn) => {
      nextLeaseHook = fn;
    },
    getJob: (shortId) => jobs.find((j) => j.shortId === shortId),
    getLease: (printerDeviceId) => leases.find((l) => l.printerDeviceId === printerDeviceId),
    $transaction: jest.fn(async (cb) => {
      const snapJobs = jobs.map((j) => ({ ...j }));
      const snapLeases = leases.map((l) => ({ ...l }));
      const snapHist = printHistories.map((h) => ({ ...h }));
      const snapReviews = reviews.map((r) => ({ ...r }));
      const snapLogs = activityLogs.map((a) => ({ ...a }));
      const hook = nextLeaseHook;
      nextLeaseHook = null;
      const tx = makeClient(hook);
      try {
        return await cb(tx);
      } catch (err) {
        jobs = snapJobs;
        leases = snapLeases;
        printHistories = snapHist;
        reviews = snapReviews;
        activityLogs = snapLogs;
        throw err;
      }
    })
  };

  return { mockPrisma };
};

const setupSocketHarness = ({
  mockPrisma,
  refundFn = jest.fn().mockResolvedValue({ status: 'REFUNDED' }),
  startPrintingProcessFn = jest.fn().mockResolvedValue({ success: true })
}) => {
  jest.resetModules();
  const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
  jest.doMock('../src/utils/prisma', () => mockPrisma);
  jest.doMock('../src/utils/logger', () => mockLogger);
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
  jest.doMock('../src/modules/payments/payments.service', () => ({
    refundPayment: refundFn
  }));
  jest.doMock('../src/services/queueService', () => ({
    MAX_PRINT_ATTEMPTS: 3,
    startPrintingProcess: startPrintingProcessFn,
    isAuthorizedAdminDiagnosticTestJob: jest.fn().mockResolvedValue(false)
  }));

  const setupSockets = require('../src/socket');
  const jobsService = require('../src/modules/jobs/jobs.service');
  const printerDeviceAdmin = require('../src/services/printerDeviceAdmin.service');

  const handlers = {};
  let connectionHandler;
  const io = {
    use: jest.fn(),
    on: jest.fn((event, cb) => {
      if (event === 'connection') connectionHandler = cb;
    }),
    to: jest.fn(() => ({ emit: jest.fn() }))
  };
  const socket = {
    id: 'agent-sock-lease',
    userType: 'printer',
    machineId: 'machine-1',
    machineName: 'Shop 1',
    join: jest.fn(),
    emit: jest.fn(),
    on: jest.fn((event, cb) => {
      handlers[event] = cb;
    })
  };

  setupSockets(io);
  connectionHandler(socket);

  return { handlers, socket, io, mockLogger, jobsService, printerDeviceAdmin, refundFn, startPrintingProcessFn };
};

describe('UP-02/UP-03 PrinterDeviceDispatchLease release safety', () => {
  afterEach(() => {
    jest.resetModules();
  });

  test('1. Successful physical completion releases only the matching active dispatch lease', async () => {
    const futureExpiry = new Date(Date.now() + 120000);
    const { mockPrisma } = createStatefulLeaseEnv({
      jobs: [
        {
          id: 'job-1',
          shortId: 'JOB_DONE_1',
          status: 'PRINTING',
          machineId: 'machine-1',
          printerDeviceId: 'dev-epson',
          printerWindowsQueueName: 'EPSON L6460 Series',
          printerDevice: { windowsPrinterName: 'EPSON L6460 Series' },
          payment: { status: 'SUCCESS' }
        }
      ],
      leases: [
        {
          printerDeviceId: 'dev-epson',
          requestId: 'req-1',
          jobShortId: 'JOB_DONE_1',
          expiresAt: futureExpiry,
          releasedAt: null
        }
      ]
    });
    const { handlers, socket } = setupSocketHarness({ mockPrisma });

    await handlers.print_physical_success({
      jobId: 'JOB_DONE_1',
      printerDeviceId: 'dev-epson',
      windowsPrinterName: 'EPSON L6460 Series',
      completionEvidence: 'windows_printservice_event_307'
    });

    expect(mockPrisma.getJob('JOB_DONE_1').status).toBe('COMPLETED');
    expect(mockPrisma.getLease('dev-epson').releasedAt).toBeInstanceOf(Date);
    expect(socket.emit).toHaveBeenCalledWith('ack_job_completed', { jobId: 'JOB_DONE_1' });
  });

  test('2. Definite spooler or non-partial physical failure releases the matching active lease', async () => {
    const futureExpiry = new Date(Date.now() + 120000);
    const { mockPrisma } = createStatefulLeaseEnv({
      jobs: [
        {
          id: 'job-2a',
          shortId: 'JOB_SPOOL_ERR',
          status: 'PRINTING',
          machineId: 'machine-1',
          printerDeviceId: 'dev-hp',
          printerWindowsQueueName: 'HP M1136',
          printerDevice: { windowsPrinterName: 'HP M1136' },
          paymentId: null,
          payment: null
        },
        {
          id: 'job-2b',
          shortId: 'JOB_PHYS_ERR',
          status: 'PRINTING',
          machineId: 'machine-1',
          printerDeviceId: 'dev-canon',
          printerWindowsQueueName: 'Canon UFR',
          printerDevice: { windowsPrinterName: 'Canon UFR' },
          paymentId: null,
          payment: null
        }
      ],
      leases: [
        {
          printerDeviceId: 'dev-hp',
          requestId: 'req-hp',
          jobShortId: 'JOB_SPOOL_ERR',
          expiresAt: futureExpiry,
          releasedAt: null
        },
        {
          printerDeviceId: 'dev-canon',
          requestId: 'req-canon',
          jobShortId: 'JOB_PHYS_ERR',
          expiresAt: futureExpiry,
          releasedAt: null
        }
      ]
    });
    const { handlers } = setupSocketHarness({ mockPrisma });

    await handlers.print_spooler_error({
      jobId: 'JOB_SPOOL_ERR',
      printerDeviceId: 'dev-hp',
      windowsPrinterName: 'HP M1136',
      error: 'DEVICE_NOT_ACTIVE'
    });
    expect(mockPrisma.getJob('JOB_SPOOL_ERR').status).toBe('FAILED');
    expect(mockPrisma.getLease('dev-hp').releasedAt).toBeInstanceOf(Date);
    expect(mockPrisma.getLease('dev-canon').releasedAt).toBeNull();

    await handlers.print_physical_error({
      jobId: 'JOB_PHYS_ERR',
      printerDeviceId: 'dev-canon',
      windowsPrinterName: 'Canon UFR',
      wasSeenInQueue: false,
      error: 'Driver rejected PDF before queue entry'
    });
    expect(mockPrisma.getJob('JOB_PHYS_ERR').status).toBe('FAILED');
    expect(mockPrisma.getLease('dev-canon').releasedAt).toBeInstanceOf(Date);
  });

  test('3. Ambiguous outcome and blocked simulation reports do NOT prematurely release the active lease', async () => {
    const futureExpiry = new Date(Date.now() + 120000);
    const { mockPrisma } = createStatefulLeaseEnv({
      jobs: [
        {
          id: 'job-amb',
          shortId: 'JOB_AMB_1',
          status: 'PRINTING',
          machineId: 'machine-1',
          printerDeviceId: 'dev-epson',
          printerWindowsQueueName: 'EPSON L6460 Series',
          printerDevice: { windowsPrinterName: 'EPSON L6460 Series' },
          paymentMode: 'CASHFREE_ONLINE',
          payment: { status: 'SUCCESS' }
        }
      ],
      leases: [
        {
          printerDeviceId: 'dev-epson',
          requestId: 'req-amb',
          jobShortId: 'JOB_AMB_1',
          expiresAt: futureExpiry,
          releasedAt: null
        }
      ]
    });
    const { handlers, socket } = setupSocketHarness({ mockPrisma });

    await handlers.print_physical_ambiguous({
      jobId: 'JOB_AMB_1',
      printerDeviceId: 'dev-epson',
      windowsPrinterName: 'EPSON L6460 Series',
      reason: 'Spooler timeout; no Event 307 confirmation',
      wasSeenInQueue: true
    });
    expect(mockPrisma.getJob('JOB_AMB_1').status).toBe('PRINTING');
    expect(mockPrisma.getLease('dev-epson').releasedAt).toBeNull();

    // Unverified simulation report on commercial job must also leave job PRINTING and lease unreleased
    await handlers.print_physical_success({
      jobId: 'JOB_AMB_1',
      printerDeviceId: 'dev-epson',
      windowsPrinterName: 'EPSON L6460 Series',
      mode: 'simulation'
    });
    expect(mockPrisma.getJob('JOB_AMB_1').status).toBe('PRINTING');
    expect(mockPrisma.getLease('dev-epson').releasedAt).toBeNull();
    expect(socket.emit).not.toHaveBeenCalledWith('ack_job_completed', expect.any(Object));
  });

  test('4. Partial print keeps lease locked on Agent report, then releases transactionally on Admin CANCELLED_AFTER_PARTIAL_PRINT resolution', async () => {
    const pastExpiry = new Date(Date.now() - 10000);
    const futureExpiry = new Date(Date.now() + 120000);
    const { mockPrisma } = createStatefulLeaseEnv({
      jobs: [
        {
          id: 'job-partial',
          shortId: 'JOB_PARTIAL_1',
          status: 'PRINTING',
          machineId: 'machine-1',
          printerDeviceId: 'dev-epson',
          printerWindowsQueueName: 'EPSON L6460 Series',
          printerDevice: { windowsPrinterName: 'EPSON L6460 Series' },
          machine: { id: 'machine-1', companyId: 'comp-1' },
          payment: { status: 'SUCCESS' }
        }
      ],
      leases: [
        {
          printerDeviceId: 'dev-epson',
          requestId: 'req-partial',
          jobShortId: 'JOB_PARTIAL_1',
          expiresAt: futureExpiry,
          releasedAt: null
        }
      ]
    });
    const { handlers, jobsService, printerDeviceAdmin } = setupSocketHarness({ mockPrisma });

    // Step A: Agent reports in-queue PaperJam -> stays PRINTING, lease NOT released
    await handlers.print_physical_error({
      jobId: 'JOB_PARTIAL_1',
      printerDeviceId: 'dev-epson',
      windowsPrinterName: 'EPSON L6460 Series',
      wasSeenInQueue: true,
      error: 'PaperJam during page 3'
    });
    expect(mockPrisma.getJob('JOB_PARTIAL_1').status).toBe('PRINTING');
    expect(mockPrisma.getLease('dev-epson').releasedAt).toBeNull();

    // Step B: Operator resolves partial print to CANCELLED_AFTER_PARTIAL_PRINT -> releases lease
    const resolved = await jobsService.resolveAmbiguousJob(
      'JOB_PARTIAL_1',
      {
        outcome: 'CANCELLED_AFTER_PARTIAL_PRINT',
        reason: 'Verified 2 partial sheets jammed in feeder',
        pagesPrintedUnknown: true
      },
      { id: 'admin-1', role: 'SUPERADMIN' }
    );
    expect(resolved.status).toBe('CANCELLED_AFTER_PARTIAL_PRINT');
    expect(mockPrisma.getLease('dev-epson').releasedAt).toBeInstanceOf(Date);

    // Expired lease for an already CANCELLED_AFTER_PARTIAL_PRINT job also passes Admin guard
    mockPrisma.getLease('dev-epson').releasedAt = null;
    mockPrisma.getLease('dev-epson').expiresAt = pastExpiry;
    await expect(
      printerDeviceAdmin.assertNoActiveDispatchLease(mockPrisma, 'dev-epson')
    ).resolves.toBeUndefined();
  });

  test('5. Duplicate completion and missing or already-released leases are idempotent', async () => {
    const initialReleaseTime = new Date('2026-12-20T12:00:00Z');
    const { mockPrisma } = createStatefulLeaseEnv({
      jobs: [
        {
          id: 'job-dup',
          shortId: 'JOB_DUP_1',
          status: 'PRINTING',
          machineId: 'machine-1',
          printerDeviceId: 'dev-epson',
          printerWindowsQueueName: 'EPSON L6460 Series',
          printerDevice: { windowsPrinterName: 'EPSON L6460 Series' },
          payment: { status: 'SUCCESS' }
        },
        {
          id: 'job-nolease',
          shortId: 'JOB_NO_LEASE',
          status: 'PRINTING',
          machineId: 'machine-1',
          printerDeviceId: 'dev-hp',
          printerWindowsQueueName: 'HP M1136',
          printerDevice: { windowsPrinterName: 'HP M1136' },
          payment: { status: 'SUCCESS' }
        }
      ],
      leases: [
        {
          printerDeviceId: 'dev-epson',
          requestId: 'req-dup',
          jobShortId: 'JOB_DUP_1',
          expiresAt: new Date(Date.now() + 120000),
          releasedAt: null
        }
      ]
    });
    const { handlers, socket } = setupSocketHarness({ mockPrisma });

    await handlers.print_physical_success({
      jobId: 'JOB_DUP_1',
      printerDeviceId: 'dev-epson',
      windowsPrinterName: 'EPSON L6460 Series',
      completionEvidence: 'windows_printservice_event_307'
    });
    const firstReleasedAt = mockPrisma.getLease('dev-epson').releasedAt;
    expect(firstReleasedAt).toBeInstanceOf(Date);

    // Manually pin exact timestamp to verify second completion does not overwrite releasedAt
    mockPrisma.getLease('dev-epson').releasedAt = initialReleaseTime;
    await handlers.print_physical_success({
      jobId: 'JOB_DUP_1',
      printerDeviceId: 'dev-epson',
      windowsPrinterName: 'EPSON L6460 Series',
      completionEvidence: 'windows_printservice_event_307'
    });
    expect(mockPrisma.getLease('dev-epson').releasedAt).toEqual(initialReleaseTime);

    // Missing lease row still succeeds cleanly without throwing
    await handlers.print_physical_success({
      jobId: 'JOB_NO_LEASE',
      printerDeviceId: 'dev-hp',
      windowsPrinterName: 'HP M1136',
      completionEvidence: 'windows_printservice_event_307'
    });
    expect(mockPrisma.getJob('JOB_NO_LEASE').status).toBe('COMPLETED');
    expect(socket.emit).toHaveBeenCalledWith('ack_job_completed', { jobId: 'JOB_NO_LEASE' });
  });

  test('6. One printer lease cannot release another printer lease or a different job lease on the same printer', async () => {
    const futureExpiry = new Date(Date.now() + 120000);
    const { mockPrisma } = createStatefulLeaseEnv({
      jobs: [
        {
          id: 'job-a',
          shortId: 'JOB_A',
          status: 'PRINTING',
          machineId: 'machine-1',
          printerDeviceId: 'dev-epson',
          printerWindowsQueueName: 'EPSON L6460 Series',
          printerDevice: { windowsPrinterName: 'EPSON L6460 Series' },
          payment: { status: 'SUCCESS' }
        },
        {
          id: 'job-b',
          shortId: 'JOB_B',
          status: 'PRINTING',
          machineId: 'machine-1',
          printerDeviceId: 'dev-hp',
          printerWindowsQueueName: 'HP M1136',
          printerDevice: { windowsPrinterName: 'HP M1136' },
          payment: { status: 'SUCCESS' }
        }
      ],
      leases: [
        {
          printerDeviceId: 'dev-epson',
          requestId: 'req-epson-other',
          jobShortId: 'JOB_OTHER_ON_EPSON',
          expiresAt: futureExpiry,
          releasedAt: null
        },
        {
          printerDeviceId: 'dev-hp',
          requestId: 'req-hp',
          jobShortId: 'JOB_B',
          expiresAt: futureExpiry,
          releasedAt: null
        }
      ]
    });
    const { handlers, socket } = setupSocketHarness({ mockPrisma });

    // Spoofed cross-device report must be rejected before touching any lease
    await handlers.print_physical_success({
      jobId: 'JOB_A',
      printerDeviceId: 'dev-hp',
      windowsPrinterName: 'HP M1136',
      completionEvidence: 'windows_printservice_event_307'
    });
    expect(mockPrisma.getJob('JOB_A').status).toBe('PRINTING');
    expect(mockPrisma.getLease('dev-hp').releasedAt).toBeNull();
    expect(mockPrisma.getLease('dev-epson').releasedAt).toBeNull();
    expect(socket.emit).not.toHaveBeenCalledWith('ack_job_completed', expect.any(Object));

    // Completing JOB_A on dev-epson must NOT release dev-hp (JOB_B) OR dev-epson's other job lease
    await handlers.print_physical_success({
      jobId: 'JOB_A',
      printerDeviceId: 'dev-epson',
      windowsPrinterName: 'EPSON L6460 Series',
      completionEvidence: 'windows_printservice_event_307'
    });
    expect(mockPrisma.getJob('JOB_A').status).toBe('COMPLETED');
    expect(mockPrisma.getLease('dev-hp').releasedAt).toBeNull();
    expect(mockPrisma.getLease('dev-epson').releasedAt).toBeNull();
  });

  test('7. Database lease-release failure rolls back transaction and never falsely marks job completed or triggers refund', async () => {
    const futureExpiry = new Date(Date.now() + 120000);
    const { mockPrisma } = createStatefulLeaseEnv({
      jobs: [
        {
          id: 'job-tx-ok',
          shortId: 'JOB_TX_SUCC',
          status: 'PRINTING',
          machineId: 'machine-1',
          printerDeviceId: 'dev-epson',
          printerWindowsQueueName: 'EPSON L6460 Series',
          printerDevice: { windowsPrinterName: 'EPSON L6460 Series' },
          payment: { status: 'SUCCESS' }
        },
        {
          id: 'job-tx-fail',
          shortId: 'JOB_TX_FAIL',
          status: 'PRINTING',
          machineId: 'machine-1',
          printerDeviceId: 'dev-hp',
          printerWindowsQueueName: 'HP M1136',
          printerDevice: { windowsPrinterName: 'HP M1136' },
          paymentId: 'pay-tx-fail',
          payment: { status: 'SUCCESS' }
        }
      ],
      leases: [
        {
          printerDeviceId: 'dev-epson',
          requestId: 'req-tx-1',
          jobShortId: 'JOB_TX_SUCC',
          expiresAt: futureExpiry,
          releasedAt: null
        },
        {
          printerDeviceId: 'dev-hp',
          requestId: 'req-tx-2',
          jobShortId: 'JOB_TX_FAIL',
          expiresAt: futureExpiry,
          releasedAt: null
        }
      ]
    });
    const refundFn = jest.fn().mockResolvedValue({ status: 'REFUNDED' });
    const { handlers, socket } = setupSocketHarness({ mockPrisma, refundFn });

    // Simulate DB failure during lease release on print_physical_success
    mockPrisma.setNextLeaseUpdateHook(async () => {
      throw new Error('DB deadlock during PrinterDeviceDispatchLease release');
    });
    await handlers.print_physical_success({
      jobId: 'JOB_TX_SUCC',
      printerDeviceId: 'dev-epson',
      windowsPrinterName: 'EPSON L6460 Series',
      completionEvidence: 'windows_printservice_event_307'
    });
    expect(mockPrisma.getJob('JOB_TX_SUCC').status).toBe('PRINTING');
    expect(mockPrisma.getLease('dev-epson').releasedAt).toBeNull();
    expect(socket.emit).not.toHaveBeenCalledWith('ack_job_completed', expect.any(Object));

    // Simulate DB failure during lease release on print_spooler_error
    mockPrisma.setNextLeaseUpdateHook(async () => {
      throw new Error('DB timeout during lease release');
    });
    await handlers.print_spooler_error({
      jobId: 'JOB_TX_FAIL',
      printerDeviceId: 'dev-hp',
      windowsPrinterName: 'HP M1136',
      error: 'SPOOLER_OFFLINE'
    });
    expect(mockPrisma.getJob('JOB_TX_FAIL').status).toBe('PRINTING');
    expect(mockPrisma.getLease('dev-hp').releasedAt).toBeNull();
    expect(refundFn).not.toHaveBeenCalled();
  });

  describe('UP-02 NOT_DISPATCHED reconciliation lease recovery', () => {
    const attachReconcileSlot = (socket, requestId, jobIds) => {
      socket.activeReconciliation = {
        requestId,
        jobIds: new Set(jobIds),
        createdAt: Date.now()
      };
    };

    test('1. Authoritative NOT_DISPATCHED resets PRINTING -> WAITING and releases matching lease atomically', async () => {
      const futureExpiry = new Date(Date.now() + 120000);
      const { mockPrisma } = createStatefulLeaseEnv({
        jobs: [
          {
            id: 'job-nd-1',
            shortId: 'ND_OK_1',
            status: 'PRINTING',
            machineId: 'machine-1',
            printerDeviceId: 'dev-epson',
            printerWindowsQueueName: 'EPSON L6460 Series',
            printerDevice: { windowsPrinterName: 'EPSON L6460 Series' },
            paymentId: 'pay-nd-1',
            payment: { status: 'SUCCESS', authorizedPrintAttempts: 1, legacyAttemptsUnknown: false },
            cost: 20,
            isTest: false,
            printAttempts: 1,
            legacyAttemptsUnknown: false,
            reservedForRetry: true
          }
        ],
        leases: [
          {
            printerDeviceId: 'dev-epson',
            requestId: 'req-lease-nd-1',
            jobShortId: 'ND_OK_1',
            expiresAt: futureExpiry,
            releasedAt: null
          }
        ]
      });
      const { handlers, socket, io, startPrintingProcessFn } = setupSocketHarness({ mockPrisma });
      attachReconcileSlot(socket, 'rec-nd-1', ['ND_OK_1']);

      await handlers.job_reconciliation_report({
        requestId: 'rec-nd-1',
        jobId: 'ND_OK_1',
        status: 'NOT_DISPATCHED',
        printerDeviceId: 'dev-epson',
        windowsPrinterName: 'EPSON L6460 Series'
      });

      expect(mockPrisma.getJob('ND_OK_1').status).toBe('WAITING');
      expect(mockPrisma.getJob('ND_OK_1').reservedForRetry).toBe(false);
      expect(mockPrisma.getLease('dev-epson').releasedAt).toBeInstanceOf(Date);
      expect(startPrintingProcessFn).toHaveBeenCalledWith('ND_OK_1', io);
    });

    test('2. Mismatched printer lease and unrelated job lease on same printer remain untouched', async () => {
      const futureExpiry = new Date(Date.now() + 120000);
      const { mockPrisma } = createStatefulLeaseEnv({
        jobs: [
          {
            id: 'job-nd-2',
            shortId: 'ND_ISO_1',
            status: 'PRINTING',
            machineId: 'machine-1',
            printerDeviceId: 'dev-epson',
            printerWindowsQueueName: 'EPSON L6460 Series',
            printerDevice: { windowsPrinterName: 'EPSON L6460 Series' },
            paymentId: 'pay-nd-2',
            payment: { status: 'SUCCESS', authorizedPrintAttempts: 1, legacyAttemptsUnknown: false },
            cost: 20,
            isTest: false,
            printAttempts: 1,
            legacyAttemptsUnknown: false
          }
        ],
        leases: [
          {
            printerDeviceId: 'dev-epson',
            requestId: 'req-epson-other',
            jobShortId: 'OTHER_JOB_ON_EPSON',
            expiresAt: futureExpiry,
            releasedAt: null
          },
          {
            printerDeviceId: 'dev-hp',
            requestId: 'req-hp-1',
            jobShortId: 'ND_ISO_1',
            expiresAt: futureExpiry,
            releasedAt: null
          }
        ]
      });
      const { handlers, socket, startPrintingProcessFn } = setupSocketHarness({ mockPrisma });
      attachReconcileSlot(socket, 'rec-nd-2', ['ND_ISO_1']);

      // Spoofed wrong printerDeviceId report must not reset or release any lease
      await handlers.job_reconciliation_report({
        requestId: 'rec-nd-2',
        jobId: 'ND_ISO_1',
        status: 'NOT_DISPATCHED',
        printerDeviceId: 'dev-hp',
        windowsPrinterName: 'HP M1136'
      });
      expect(mockPrisma.getJob('ND_ISO_1').status).toBe('PRINTING');
      expect(mockPrisma.getLease('dev-hp').releasedAt).toBeNull();
      expect(mockPrisma.getLease('dev-epson').releasedAt).toBeNull();
      expect(startPrintingProcessFn).not.toHaveBeenCalled();

      // Valid NOT_DISPATCHED for dev-epson must NOT touch dev-hp or ANOTHER job lease on dev-epson
      await handlers.job_reconciliation_report({
        requestId: 'rec-nd-2',
        jobId: 'ND_ISO_1',
        status: 'NOT_DISPATCHED',
        printerDeviceId: 'dev-epson',
        windowsPrinterName: 'EPSON L6460 Series'
      });
      expect(mockPrisma.getJob('ND_ISO_1').status).toBe('WAITING');
      expect(mockPrisma.getLease('dev-hp').releasedAt).toBeNull();
      expect(mockPrisma.getLease('dev-epson').releasedAt).toBeNull();
    });

    test('3. Already-released lease is idempotent and preserves its original releasedAt timestamp', async () => {
      const priorReleasedAt = new Date('2026-12-20T11:30:00Z');
      const { mockPrisma } = createStatefulLeaseEnv({
        jobs: [
          {
            id: 'job-nd-3',
            shortId: 'ND_IDEMP_1',
            status: 'PRINTING',
            machineId: 'machine-1',
            printerDeviceId: 'dev-epson',
            printerWindowsQueueName: 'EPSON L6460 Series',
            printerDevice: { windowsPrinterName: 'EPSON L6460 Series' },
            paymentId: 'pay-nd-3',
            payment: { status: 'SUCCESS', authorizedPrintAttempts: 1, legacyAttemptsUnknown: false },
            cost: 20,
            isTest: false,
            printAttempts: 1,
            legacyAttemptsUnknown: false
          }
        ],
        leases: [
          {
            printerDeviceId: 'dev-epson',
            requestId: 'req-idemp',
            jobShortId: 'ND_IDEMP_1',
            expiresAt: new Date(Date.now() + 120000),
            releasedAt: priorReleasedAt
          }
        ]
      });
      const { handlers, socket, startPrintingProcessFn } = setupSocketHarness({ mockPrisma });
      attachReconcileSlot(socket, 'rec-nd-3', ['ND_IDEMP_1']);

      await handlers.job_reconciliation_report({
        requestId: 'rec-nd-3',
        jobId: 'ND_IDEMP_1',
        status: 'NOT_DISPATCHED',
        printerDeviceId: 'dev-epson',
        windowsPrinterName: 'EPSON L6460 Series'
      });

      expect(mockPrisma.getJob('ND_IDEMP_1').status).toBe('WAITING');
      expect(mockPrisma.getLease('dev-epson').releasedAt).toEqual(priorReleasedAt);
      expect(startPrintingProcessFn).toHaveBeenCalledWith('ND_IDEMP_1', expect.anything());
    });

    test('4. Ambiguous report or open ambiguity/review lock does NOT release lease or reset job', async () => {
      const futureExpiry = new Date(Date.now() + 120000);
      const { mockPrisma } = createStatefulLeaseEnv({
        jobs: [
          {
            id: 'job-nd-4',
            shortId: 'ND_AMB_1',
            status: 'PRINTING',
            machineId: 'machine-1',
            printerDeviceId: 'dev-epson',
            printerWindowsQueueName: 'EPSON L6460 Series',
            printerDevice: { windowsPrinterName: 'EPSON L6460 Series' },
            paymentId: 'pay-nd-4',
            payment: { status: 'SUCCESS', authorizedPrintAttempts: 1, legacyAttemptsUnknown: false },
            cost: 20,
            isTest: false,
            printAttempts: 1,
            legacyAttemptsUnknown: false
          }
        ],
        leases: [
          {
            printerDeviceId: 'dev-epson',
            requestId: 'req-amb-nd',
            jobShortId: 'ND_AMB_1',
            expiresAt: futureExpiry,
            releasedAt: null
          }
        ],
        reviews: [
          {
            id: 'rev-nd-1',
            printJobId: 'job-nd-4',
            discrepancyType: 'STUCK_PRINT_JOB_REQUIRES_OPERATOR_REVIEW',
            resolved: false
          }
        ]
      });
      const { handlers, socket, startPrintingProcessFn } = setupSocketHarness({ mockPrisma });

      // A) Non-NOT_DISPATCHED ambiguous status report
      attachReconcileSlot(socket, 'rec-nd-4a', ['ND_AMB_1']);
      await handlers.job_reconciliation_report({
        requestId: 'rec-nd-4a',
        jobId: 'ND_AMB_1',
        status: 'AMBIGUOUS',
        printerDeviceId: 'dev-epson',
        windowsPrinterName: 'EPSON L6460 Series'
      });
      expect(mockPrisma.getJob('ND_AMB_1').status).toBe('PRINTING');
      expect(mockPrisma.getLease('dev-epson').releasedAt).toBeNull();

      // B) Even NOT_DISPATCHED blocked when open operator review exists
      attachReconcileSlot(socket, 'rec-nd-4b', ['ND_AMB_1']);
      await handlers.job_reconciliation_report({
        requestId: 'rec-nd-4b',
        jobId: 'ND_AMB_1',
        status: 'NOT_DISPATCHED',
        printerDeviceId: 'dev-epson',
        windowsPrinterName: 'EPSON L6460 Series'
      });
      expect(mockPrisma.getJob('ND_AMB_1').status).toBe('PRINTING');
      expect(mockPrisma.getLease('dev-epson').releasedAt).toBeNull();
      expect(startPrintingProcessFn).not.toHaveBeenCalled();
    });

    test('5. Physical dispatch evidence (success or partial-print PrintHistory, or SPOOLER_ACCEPTED status) blocks NOT_DISPATCHED release', async () => {
      const futureExpiry = new Date(Date.now() + 120000);
      const { mockPrisma } = createStatefulLeaseEnv({
        jobs: [
          {
            id: 'job-nd-5',
            shortId: 'ND_PHYS_1',
            status: 'PRINTING',
            machineId: 'machine-1',
            printerDeviceId: 'dev-epson',
            printerWindowsQueueName: 'EPSON L6460 Series',
            printerDevice: { windowsPrinterName: 'EPSON L6460 Series' },
            paymentId: 'pay-nd-5',
            payment: { status: 'SUCCESS', authorizedPrintAttempts: 1, legacyAttemptsUnknown: false },
            cost: 20,
            isTest: false,
            printAttempts: 1,
            legacyAttemptsUnknown: false
          }
        ],
        leases: [
          {
            printerDeviceId: 'dev-epson',
            requestId: 'req-phys-nd',
            jobShortId: 'ND_PHYS_1',
            expiresAt: futureExpiry,
            releasedAt: null
          }
        ],
        printHistories: [
          {
            id: 'hist-partial-1',
            printJobId: 'job-nd-5',
            success: false,
            pagesPrintedUnknown: true,
            errorDetails: 'Partial physical output detected'
          }
        ]
      });
      const { handlers, socket, startPrintingProcessFn } = setupSocketHarness({ mockPrisma });

      // Report showing SPOOLER_ACCEPTED never transitions or releases
      attachReconcileSlot(socket, 'rec-nd-5a', ['ND_PHYS_1']);
      await handlers.job_reconciliation_report({
        requestId: 'rec-nd-5a',
        jobId: 'ND_PHYS_1',
        status: 'SPOOLER_ACCEPTED',
        printerDeviceId: 'dev-epson',
        windowsPrinterName: 'EPSON L6460 Series'
      });
      expect(mockPrisma.getJob('ND_PHYS_1').status).toBe('PRINTING');
      expect(mockPrisma.getLease('dev-epson').releasedAt).toBeNull();

      // NOT_DISPATCHED blocked when PrintHistory shows pagesPrintedUnknown / physical dispatch evidence
      attachReconcileSlot(socket, 'rec-nd-5b', ['ND_PHYS_1']);
      await handlers.job_reconciliation_report({
        requestId: 'rec-nd-5b',
        jobId: 'ND_PHYS_1',
        status: 'NOT_DISPATCHED',
        printerDeviceId: 'dev-epson',
        windowsPrinterName: 'EPSON L6460 Series'
      });
      expect(mockPrisma.getJob('ND_PHYS_1').status).toBe('PRINTING');
      expect(mockPrisma.getLease('dev-epson').releasedAt).toBeNull();
      expect(startPrintingProcessFn).not.toHaveBeenCalled();
    });

    test('6. Transaction failure during NOT_DISPATCHED lease release rolls back both job status and lease state', async () => {
      const futureExpiry = new Date(Date.now() + 120000);
      const { mockPrisma } = createStatefulLeaseEnv({
        jobs: [
          {
            id: 'job-nd-6',
            shortId: 'ND_ROLLBACK_1',
            status: 'PRINTING',
            machineId: 'machine-1',
            printerDeviceId: 'dev-epson',
            printerWindowsQueueName: 'EPSON L6460 Series',
            printerDevice: { windowsPrinterName: 'EPSON L6460 Series' },
            paymentId: 'pay-nd-6',
            payment: { status: 'SUCCESS', authorizedPrintAttempts: 1, legacyAttemptsUnknown: false },
            cost: 20,
            isTest: false,
            printAttempts: 1,
            legacyAttemptsUnknown: false
          }
        ],
        leases: [
          {
            printerDeviceId: 'dev-epson',
            requestId: 'req-rb-nd',
            jobShortId: 'ND_ROLLBACK_1',
            expiresAt: futureExpiry,
            releasedAt: null
          }
        ]
      });
      const { handlers, socket, startPrintingProcessFn } = setupSocketHarness({ mockPrisma });
      attachReconcileSlot(socket, 'rec-nd-6', ['ND_ROLLBACK_1']);

      mockPrisma.setNextLeaseUpdateHook(async () => {
        throw new Error('DB deadlock releasing NOT_DISPATCHED lease');
      });

      await handlers.job_reconciliation_report({
        requestId: 'rec-nd-6',
        jobId: 'ND_ROLLBACK_1',
        status: 'NOT_DISPATCHED',
        printerDeviceId: 'dev-epson',
        windowsPrinterName: 'EPSON L6460 Series'
      });

      expect(mockPrisma.getJob('ND_ROLLBACK_1').status).toBe('PRINTING');
      expect(mockPrisma.getLease('dev-epson').releasedAt).toBeNull();
      expect(startPrintingProcessFn).not.toHaveBeenCalled();
    });
  });
});
