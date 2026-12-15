'use strict';

/**
 * P1-02 / P1-05: stale PRINTING jobs must be preserved for operator review.
 * Uncertain physical outcomes must not trigger automatic failure or refund.
 */
const {
  flagStuckJobsForOperatorReview
} = require('../../backend/src/services/queueService');
const setupSockets = require('../../backend/src/socket');
const prisma = require('../../backend/src/utils/prisma');

describe('P1-02 / P1-05: Operator review and refund safety', () => {
  const BASE_NOW = new Date('2026-11-13T12:00:00.000Z');
  const CUTOFF = new Date('2026-11-13T11:45:00.000Z');

  const makeDb = ({
    jobs = [],
    existing = null,
    existingByJobId = {},
    createError = null
  } = {}) => ({
    printJob: {
      findMany: jest.fn().mockResolvedValue(jobs),
      updateMany: jest.fn(),
      update: jest.fn()
    },
    payment: {
      update: jest.fn()
    },
    refund: {
      create: jest.fn(),
      update: jest.fn()
    },
    reconciliationRecord: {
      findFirst: jest.fn().mockImplementation(async ({ where }) => (
        Object.prototype.hasOwnProperty.call(existingByJobId, where.printJobId)
          ? existingByJobId[where.printJobId]
          : existing
      )),
      create: jest.fn().mockImplementation(async (args) => {
        if (createError) throw createError;
        return { id: 'recon_test_1', ...args.data };
      })
    }
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('1. Stale PRINTING job creates an operator-review record without changing payment, refund, or job state', async () => {
    const job = {
      id: 'job-ambiguous-1',
      shortId: 'PG-AMB-1',
      status: 'PRINTING',
      updatedAt: new Date('2026-11-13T11:30:00.000Z'),
      paymentId: 'pay_123',
      paymentMode: 'CASHFREE_ONLINE',
      payment: {
        paymentMethod: 'UPI',
        gatewayOrderId: 'order_123'
      }
    };
    const db = makeDb({ jobs: [job] });

    const result = await flagStuckJobsForOperatorReview({
      prismaClient: db,
      now: BASE_NOW,
      staleMs: 15 * 60 * 1000
    });

    expect(db.printJob.findMany).toHaveBeenCalledWith({
      where: { status: 'PRINTING', updatedAt: { lt: CUTOFF } },
      include: { payment: true }
    });
    expect(db.reconciliationRecord.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        paymentId: 'pay_123',
        printJobId: 'job-ambiguous-1',
        status: 'MANUAL_REVIEW_REQUIRED',
        discrepancyType: 'STUCK_PRINT_JOB_REQUIRES_OPERATOR_REVIEW',
        details: expect.stringContaining('Do not auto-transition to FAILED')
      })
    });
    expect(result).toEqual({
      scannedCount: 1,
      createdCount: 1,
      alreadyOpenCount: 0,
      failedCount: 0,
      errors: []
    });
    expect(db.printJob.update).not.toHaveBeenCalled();
    expect(db.printJob.updateMany).not.toHaveBeenCalled();
    expect(db.payment.update).not.toHaveBeenCalled();
    expect(db.refund.create).not.toHaveBeenCalled();
    expect(db.refund.update).not.toHaveBeenCalled();
  });

  test('2. An existing unresolved reconciliation is not duplicated on a later scan', async () => {
    const db = makeDb({
      jobs: [{ id: 'job-duplicate', shortId: 'PG-DUP', paymentId: 'pay_456' }],
      existing: { id: 'recon_existing', resolved: false }
    });

    const result = await flagStuckJobsForOperatorReview({
      prismaClient: db,
      now: BASE_NOW,
      staleMs: 15 * 60 * 1000
    });

    expect(db.reconciliationRecord.findFirst).toHaveBeenCalledWith({
      where: {
        printJobId: 'job-duplicate',
        discrepancyType: 'STUCK_PRINT_JOB_REQUIRES_OPERATOR_REVIEW',
        resolved: false
      }
    });
    expect(db.reconciliationRecord.create).not.toHaveBeenCalled();
    expect(result.createdCount).toBe(0);
    expect(result.alreadyOpenCount).toBe(1);
  });

  test('3. A scan with both existing and new review records creates only the missing record', async () => {
    const db = makeDb({
      jobs: [
        { id: 'job-already-reviewed', shortId: 'PG-OPEN', paymentId: 'pay_open' },
        { id: 'job-needs-review', shortId: 'PG-NEW', paymentId: 'pay_new' }
      ],
      existingByJobId: {
        'job-already-reviewed': { id: 'recon_existing', resolved: false }
      }
    });

    const result = await flagStuckJobsForOperatorReview({
      prismaClient: db,
      now: BASE_NOW,
      staleMs: 15 * 60 * 1000
    });

    expect(db.reconciliationRecord.findFirst).toHaveBeenCalledTimes(2);
    expect(db.reconciliationRecord.create).toHaveBeenCalledTimes(1);
    expect(db.reconciliationRecord.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        printJobId: 'job-needs-review',
        paymentId: 'pay_new',
        status: 'MANUAL_REVIEW_REQUIRED',
        discrepancyType: 'STUCK_PRINT_JOB_REQUIRES_OPERATOR_REVIEW'
      })
    });
    expect(result).toEqual({
      scannedCount: 2,
      createdCount: 1,
      alreadyOpenCount: 1,
      failedCount: 0,
      errors: []
    });
  });

  test('4. Reconciliation persistence error is reported and the PRINTING job remains untouched', async () => {
    const db = makeDb({
      jobs: [{ id: 'job-db-error', shortId: 'PG-DB-ERR', paymentId: 'pay_999' }],
      createError: new Error('synthetic database failure')
    });
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    const result = await flagStuckJobsForOperatorReview({
      prismaClient: db,
      now: BASE_NOW,
      staleMs: 15 * 60 * 1000
    });

    expect(result.failedCount).toBe(1);
    expect(result.errors).toEqual([
      expect.objectContaining({ jobId: 'job-db-error', error: 'synthetic database failure' })
    ]);
    expect(db.printJob.update).not.toHaveBeenCalled();
    expect(db.printJob.updateMany).not.toHaveBeenCalled();
    expect(db.payment.update).not.toHaveBeenCalled();
    expect(db.refund.create).not.toHaveBeenCalled();
    expect(db.refund.update).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  test('5. No stale PRINTING jobs produces an empty summary and performs no writes', async () => {
    const db = makeDb();
    const result = await flagStuckJobsForOperatorReview({
      prismaClient: db,
      now: BASE_NOW,
      staleMs: 15 * 60 * 1000
    });

    expect(result).toEqual({
      scannedCount: 0,
      createdCount: 0,
      alreadyOpenCount: 0,
      failedCount: 0,
      errors: []
    });
    expect(db.reconciliationRecord.findFirst).not.toHaveBeenCalled();
    expect(db.reconciliationRecord.create).not.toHaveBeenCalled();
    expect(db.printJob.update).not.toHaveBeenCalled();
    expect(db.payment.update).not.toHaveBeenCalled();
    expect(db.refund.create).not.toHaveBeenCalled();
  });

  test('6. print_physical_ambiguous atomically logs PrintHistory and touches updatedAt', async () => {
    let registeredHandlers = {};
    let connectionHandler;
    const mockIo = {
      use: jest.fn(),
      on: jest.fn((event, handler) => {
        if (event === 'connection') connectionHandler = handler;
      }),
      to: jest.fn(() => ({ emit: jest.fn() }))
    };
    const mockSocket = {
      id: 'sock_p1',
      userType: 'printer',
      machineId: 'm-1',
      join: jest.fn(),
      emit: jest.fn(),
      on: jest.fn((event, handler) => { registeredHandlers[event] = handler; })
    };

    const originalTransaction = prisma.$transaction;
    const mockTx = {
      printJob: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'job-tx-1',
          shortId: 'PG-TX-1',
          machineId: 'm-1',
          status: 'PRINTING'
        }),
        update: jest.fn().mockResolvedValue({ id: 'job-tx-1' })
      },
      printHistory: {
        create: jest.fn().mockResolvedValue({ id: 'hist-tx-1' })
      }
    };

    try {
      prisma.$transaction = jest.fn(async (callback) => callback(mockTx));
      setupSockets(mockIo);
      expect(connectionHandler).toBeDefined();
      connectionHandler(mockSocket);

      const ambiguityHandler = registeredHandlers.print_physical_ambiguous;
      expect(typeof ambiguityHandler).toBe('function');
      await ambiguityHandler({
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
      expect(mockTx.printJob.update).toHaveBeenCalledWith({
        where: { id: 'job-tx-1' },
        data: { updatedAt: expect.any(Date) }
      });
    } finally {
      prisma.$transaction = originalTransaction;
    }
  });
});
