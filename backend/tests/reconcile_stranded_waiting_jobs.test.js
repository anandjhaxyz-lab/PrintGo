jest.mock('../src/utils/prisma', () => ({
  printJob: { findMany: jest.fn() },
  refund: { findFirst: jest.fn() }
}));

jest.mock('../src/services/redisClient', () => ({ connection: null }));

const prisma = require('../src/utils/prisma');
const { reconcileStrandedWaitingJobs } = require('../src/services/queueService');

describe('UP-02 stranded WAITING reconciler accounting', () => {
  const oldUpdatedAt = new Date(Date.now() - 60000);

  beforeEach(() => {
    jest.clearAllMocks();
    prisma.refund.findFirst.mockResolvedValue(null);
  });

  it('skips a payment already at the three-attempt ceiling and does not count a refused dispatch', async () => {
    prisma.printJob.findMany.mockResolvedValue([
      {
        shortId: 'job-at-cap',
        status: 'WAITING',
        updatedAt: oldUpdatedAt,
        printAttempts: 1,
        legacyAttemptsUnknown: false,
        reservedForRetry: false,
        paymentId: 'payment-at-cap',
        payment: { status: 'SUCCESS', authorizedPrintAttempts: 3, legacyAttemptsUnknown: false }
      },
      {
        shortId: 'job-refused',
        status: 'WAITING',
        updatedAt: oldUpdatedAt,
        printAttempts: 1,
        legacyAttemptsUnknown: false,
        reservedForRetry: false,
        paymentId: 'payment-under-cap',
        payment: { status: 'SUCCESS', authorizedPrintAttempts: 1, legacyAttemptsUnknown: false }
      }
    ]);

    const dispatch = jest.fn().mockResolvedValue({
      success: false,
      code: 'DISPATCH_REFUSED',
      message: 'Dispatch was refused by the processor'
    });

    const summary = await reconcileStrandedWaitingJobs({
      prismaClient: prisma,
      thresholdMs: 30000,
      startPrintingProcessFn: dispatch
    });

    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledWith('job-refused', null, { isAuthorizedRetry: false });
    expect(summary.scannedCount).toBe(2);
    expect(summary.dispatchedCount).toBe(0);
    expect(summary.skippedCount).toBe(2);
    expect(summary.errors).toEqual([
      { shortId: 'job-refused', error: 'Dispatch was refused by the processor' }
    ]);
  });

  it('counts an accepted dispatch when the direct processor returns success', async () => {
    prisma.printJob.findMany.mockResolvedValue([
      {
        shortId: 'job-accepted',
        status: 'WAITING',
        updatedAt: oldUpdatedAt,
        printAttempts: 1,
        legacyAttemptsUnknown: false,
        reservedForRetry: true,
        paymentId: null,
        payment: null
      }
    ]);

    const dispatch = jest.fn().mockResolvedValue({ success: true });

    const summary = await reconcileStrandedWaitingJobs({
      prismaClient: prisma,
      thresholdMs: 30000,
      startPrintingProcessFn: dispatch
    });

    expect(dispatch).toHaveBeenCalledWith('job-accepted', null, { isAuthorizedRetry: true });
    expect(summary.dispatchedCount).toBe(1);
    expect(summary.skippedCount).toBe(0);
    expect(summary.errors).toHaveLength(0);
  });
});
