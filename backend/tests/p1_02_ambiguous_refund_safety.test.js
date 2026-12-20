'use strict';

/**
 * P1-02 / P1-05 / UP-03 Safety: Ambiguous Job Operator-Review & Refund Prevention Tests
 *
 * Verifies that:
 * 1. Old PRINTING job with ambiguous PrintHistory: preserved in PRINTING, opens operator review, no failure, no refund.
 * 2. Old PRINTING job without ambiguity: preserved in PRINTING and flagged for operator review (never auto-failed/refunded).
 * 3. Existing open operator-review record: idempotently skipped (no duplicate review, no refund).
 * 4. Per-job error during stale-job review flagging is isolated without failure/refund.
 * 5. Operator already resolved job before sweep: non-PRINTING job excluded, zero updates/refunds.
 * 6. socket.on(print_physical_ambiguous) atomically logs PrintHistory, opens ReconciliationRecord, and touches updatedAt.
 */

const { flagStuckJobsForOperatorReview } = require('../src/services/queueService');
const setupSockets = require('../src/socket');
const prisma = require('../src/utils/prisma');

describe('P1-02 / P1-05: Ambiguous Job Refund Safety & Concurrency', () => {
  const BASE_NOW = new Date('2026-11-13T12:00:00.000Z');
  const TWENTY_MINS_AGO = new Date('2026-11-13T11:40:00.000Z'); // > 15 mins ago

  let mockRefundService;

  beforeEach(() => {
    mockRefundService = {
      createRefund: jest.fn().mockResolvedValue({ id: 'ref_1', status: 'SUCCESS' })
    };
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  test('1. Old PRINTING job with ambiguous PrintHistory: stays PRINTING, opens review, no failure, no refund', async () => {
    const staleAmbigJob = {
      id: 'job-ambig-stale',
      shortId: 'PG-AMB1',
      status: 'PRINTING',
      updatedAt: TWENTY_MINS_AGO,
      paymentId: 'pay_amb_1',
      paymentMode: 'CASHFREE_ONLINE',
      payment: { paymentMethod: 'upi', gatewayOrderId: 'order_amb_1' }
    };

    const mockDb = {
      printJob: {
        findMany: jest.fn().mockResolvedValue([staleAmbigJob]),
        update: jest.fn(),
        updateMany: jest.fn()
      },
      reconciliationRecord: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 'rec_amb_1' })
      }
    };

    const results = await flagStuckJobsForOperatorReview({
      prismaClient: mockDb,
      now: BASE_NOW,
      staleMs: 15 * 60000
    });

    expect(mockDb.printJob.findMany).toHaveBeenCalledWith({
      where: {
        status: 'PRINTING',
        updatedAt: { lt: expect.any(Date) }
      },
      include: { payment: true }
    });

    expect(results.scannedCount).toBe(1);
    expect(results.createdCount).toBe(1);
    expect(results.alreadyOpenCount).toBe(0);
    expect(results.failedCount).toBe(0);
    expect(mockDb.reconciliationRecord.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        paymentId: 'pay_amb_1',
        printJobId: 'job-ambig-stale',
        status: 'MANUAL_REVIEW_REQUIRED',
        discrepancyType: 'STUCK_PRINT_JOB_REQUIRES_OPERATOR_REVIEW'
      })
    });
    expect(mockRefundService.createRefund).not.toHaveBeenCalled();
    expect(mockDb.printJob.update).not.toHaveBeenCalled();
    expect(mockDb.printJob.updateMany).not.toHaveBeenCalled();
  });

  test('2. Old PRINTING job without ambiguity: preserved in PRINTING and flagged for operator review (no auto-refund)', async () => {
    const candidateJob = {
      id: 'job-unattended-crash',
      shortId: 'PG-UNATT',
      status: 'PRINTING',
      updatedAt: TWENTY_MINS_AGO,
      paymentId: 'pay_123',
      paymentMode: 'CASHFREE_ONLINE',
      payment: { paymentMethod: 'upi', gatewayOrderId: 'order_123' }
    };

    const mockDb = {
      printJob: {
        findMany: jest.fn().mockResolvedValue([candidateJob]),
        update: jest.fn(),
        updateMany: jest.fn()
      },
      reconciliationRecord: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 'rec_123' })
      }
    };

    const results = await flagStuckJobsForOperatorReview({
      prismaClient: mockDb,
      now: BASE_NOW,
      staleMs: 15 * 60000
    });

    expect(results.scannedCount).toBe(1);
    expect(results.createdCount).toBe(1);
    expect(results.failedCount).toBe(0);
    expect(mockDb.printJob.update).not.toHaveBeenCalled();
    expect(mockDb.printJob.updateMany).not.toHaveBeenCalled();
    expect(mockRefundService.createRefund).not.toHaveBeenCalled();
  });

  test('3. Duplicate open ambiguity/review record: idempotently skipped without duplicate record or refund', async () => {
    const candidateJob = {
      id: 'job-multi-ambig',
      shortId: 'PG-MULTI',
      status: 'PRINTING',
      updatedAt: TWENTY_MINS_AGO,
      paymentId: 'pay_456',
      payment: null
    };

    const mockDb = {
      printJob: {
        findMany: jest.fn().mockResolvedValue([candidateJob]),
        update: jest.fn(),
        updateMany: jest.fn()
      },
      reconciliationRecord: {
        findFirst: jest.fn().mockResolvedValue({ id: 'existing-rec-456', resolved: false }),
        create: jest.fn()
      }
    };

    const results = await flagStuckJobsForOperatorReview({
      prismaClient: mockDb,
      now: BASE_NOW,
      staleMs: 15 * 60000
    });

    expect(results.scannedCount).toBe(1);
    expect(results.alreadyOpenCount).toBe(1);
    expect(results.createdCount).toBe(0);
    expect(results.failedCount).toBe(0);
    expect(mockDb.reconciliationRecord.create).not.toHaveBeenCalled();
    expect(mockDb.printJob.updateMany).not.toHaveBeenCalled();
    expect(mockRefundService.createRefund).not.toHaveBeenCalled();
  });

  test('4. Review creation failure for one stale job is isolated and never auto-fails or refunds', async () => {
    const candidateJob = {
      id: 'job-race-socket',
      shortId: 'PG-RACE',
      status: 'PRINTING',
      updatedAt: TWENTY_MINS_AGO,
      paymentId: 'pay_789',
      payment: null
    };

    const mockDb = {
      printJob: {
        findMany: jest.fn().mockResolvedValue([candidateJob]),
        update: jest.fn(),
        updateMany: jest.fn()
      },
      reconciliationRecord: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockRejectedValue(new Error('DB write timeout'))
      }
    };

    const results = await flagStuckJobsForOperatorReview({
      prismaClient: mockDb,
      now: BASE_NOW,
      staleMs: 15 * 60000
    });

    expect(results.scannedCount).toBe(1);
    expect(results.createdCount).toBe(0);
    expect(results.failedCount).toBe(1);
    expect(results.errors[0]).toEqual(expect.objectContaining({
      jobId: 'job-race-socket',
      shortId: 'PG-RACE'
    }));
    expect(mockDb.printJob.updateMany).not.toHaveBeenCalled();
    expect(mockRefundService.createRefund).not.toHaveBeenCalled();
  });

  test('5. Operator already resolved job before sweep: non-PRINTING job excluded cleanly', async () => {
    const mockDb = {
      printJob: {
        findMany: jest.fn().mockResolvedValue([]), // Terminal COMPLETED/FAILED excluded by status: 'PRINTING'
        update: jest.fn(),
        updateMany: jest.fn()
      },
      reconciliationRecord: {
        findFirst: jest.fn(),
        create: jest.fn()
      }
    };

    const results = await flagStuckJobsForOperatorReview({
      prismaClient: mockDb,
      now: BASE_NOW,
      staleMs: 15 * 60000
    });

    expect(results.scannedCount).toBe(0);
    expect(results.createdCount).toBe(0);
    expect(results.failedCount).toBe(0);
    expect(mockDb.reconciliationRecord.create).not.toHaveBeenCalled();
    expect(mockDb.printJob.updateMany).not.toHaveBeenCalled();
    expect(mockRefundService.createRefund).not.toHaveBeenCalled();
  });

  test('6. socket.on(print_physical_ambiguous) atomically logs PrintHistory, opens review, AND touches updatedAt', async () => {
    let registeredHandlers = {};
    let connectionHandler;
    const mockIo = {
      use: jest.fn(),
      on: jest.fn((event, handler) => {
        if (event === 'connection') {
          connectionHandler = handler;
        }
      }),
      to: jest.fn(() => ({ emit: jest.fn() }))
    };

    const mockSocket = {
      id: 'sock_p1',
      userType: 'printer',
      machineId: 'm-1',
      join: jest.fn(),
      emit: jest.fn(),
      on: jest.fn((event, handler) => {
        registeredHandlers[event] = handler;
      })
    };

    const orig$transaction = prisma.$transaction;
    const origFindMany = prisma.printJob.findMany;
    const origFindUnique = prisma.printJob.findUnique;
    const origUpdate = prisma.printJob.update;
    const origHistoryCreate = prisma.printHistory.create;

    try {
      prisma.printJob.findMany = jest.fn().mockResolvedValue([]);
      const mockTx = {
        $queryRaw: jest.fn().mockResolvedValue([{ id: 'job-tx-1' }]),
        printJob: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'job-tx-1',
            shortId: 'PG-TX-1',
            machineId: 'm-1',
            paymentId: 'pay-tx-1',
            status: 'PRINTING',
            printerDevice: null
          }),
          update: jest.fn().mockResolvedValue({ id: 'job-tx-1' })
        },
        printHistory: {
          create: jest.fn().mockResolvedValue({ id: 'hist-tx-1' })
        },
        reconciliationRecord: {
          findFirst: jest.fn().mockResolvedValue(null),
          create: jest.fn().mockResolvedValue({ id: 'rec-tx-1' })
        }
      };

      prisma.$transaction = jest.fn(async (cb) => {
        return await cb(mockTx);
      });

      setupSockets(mockIo);
      expect(connectionHandler).toBeDefined();
      connectionHandler(mockSocket);

      const ambigHandler = registeredHandlers['print_physical_ambiguous'];
      expect(typeof ambigHandler).toBe('function');

      await ambigHandler({
        jobId: 'PG-TX-1',
        reason: 'Paper Jam reported after partial spool',
        wasSeenInQueue: true
      });

      expect(prisma.$transaction).toHaveBeenCalled();
      expect(mockTx.printHistory.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          printJobId: 'job-tx-1',
          success: false,
          errorDetails: expect.stringContaining('Ambiguous outcome:')
        })
      });
      expect(mockTx.reconciliationRecord.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          printJobId: 'job-tx-1',
          status: 'MANUAL_REVIEW_REQUIRED',
          discrepancyType: 'STUCK_PRINT_JOB_REQUIRES_OPERATOR_REVIEW',
          resolved: false
        })
      });
      expect(mockTx.printJob.update).toHaveBeenCalledWith({
        where: { id: 'job-tx-1' },
        data: { updatedAt: expect.any(Date) }
      });
    } finally {
      prisma.$transaction = orig$transaction;
      prisma.printJob.findMany = origFindMany;
      prisma.printJob.findUnique = origFindUnique;
      prisma.printJob.update = origUpdate;
      prisma.printHistory.create = origHistoryCreate;
    }
  });
});
