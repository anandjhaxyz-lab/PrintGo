jest.mock('../src/utils/prisma', () => ({
  $transaction: jest.fn(),
  printJob: { findUnique: jest.fn() },
  reconciliationRecord: {
    findFirst: jest.fn(),
    create: jest.fn(),
    update: jest.fn()
  },
  activityLog: { create: jest.fn() }
}));

const prisma = require('../src/utils/prisma');
const cashSettlementService = require('../src/services/cashSettlement.service');

const makeCashJob = (overrides = {}) => ({
  id: 'cash-print-job-id',
  shortId: 'cashjob01',
  status: 'FAILED',
  paymentId: 'cash-payment-id',
  paymentMode: 'CASH_AT_COUNTER',
  machineId: 'machine-cash',
  payment: {
    id: 'cash-payment-id',
    status: 'SUCCESS',
    amount: 2,
    currency: 'INR',
    paymentMethod: 'cash',
    paymentGroup: 'cash',
    gatewayOrderId: 'cash_order_cashjob01'
  },
  ...overrides
});

describe('Manual cash settlement workflow', () => {
  let tx;

  beforeEach(() => {
    jest.clearAllMocks();
    tx = {
      $executeRawUnsafe: jest.fn().mockResolvedValue(1),
      printJob: { findUnique: jest.fn().mockResolvedValue(makeCashJob()) },
      reconciliationRecord: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockImplementation(async ({ data }) => ({ id: 'cash-review-1', ...data })),
        update: jest.fn().mockImplementation(async ({ where, data }) => ({ id: where.id, ...data }))
      },
      activityLog: { create: jest.fn().mockResolvedValue({ id: 'activity-1' }) }
    };
    prisma.$transaction.mockImplementation(async (callback) => callback(tx));
    prisma.reconciliationRecord.findFirst.mockReset();
    prisma.reconciliationRecord.findFirst.mockResolvedValue(null);
    prisma.reconciliationRecord.create.mockReset();
    prisma.reconciliationRecord.create.mockImplementation(async ({ data }) => ({ id: 'cash-review-1', ...data }));
  });

  test('failed cash spooler job creates one open review record and no gateway-refund row', async () => {
    const result = await cashSettlementService.recordManualCashSettlementReview({
      job: makeCashJob(),
      code: 'PRINT_SPOOLER_FAILURE',
      reason: 'Printer Agent could not submit the document'
    });

    expect(result.created).toBe(true);
    expect(result.record.discrepancyType).toBe('CASH_REFUND_REQUIRES_MANUAL_SETTLEMENT');
    expect(prisma.reconciliationRecord.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        paymentId: 'cash-payment-id',
        printJobId: 'cash-print-job-id',
        status: 'MANUAL_REVIEW_REQUIRED',
        resolved: false,
        dispatchState: 'NOT_DISPATCHED'
      })
    });
    expect(JSON.parse(result.record.details)).toMatchObject({
      jobShortId: 'cashjob01',
      amount: 2,
      code: 'PRINT_SPOOLER_FAILURE'
    });
  });

  test('repeated spooler errors reuse the existing open review record', async () => {
    const existing = { id: 'open-cash-review', resolved: false };
    prisma.reconciliationRecord.findFirst.mockResolvedValue(existing);

    const result = await cashSettlementService.recordManualCashSettlementReview({
      job: makeCashJob(),
      code: 'PRINT_SPOOLER_FAILURE',
      reason: 'Repeated report'
    });

    expect(result).toEqual({ record: existing, created: false });
    expect(prisma.reconciliationRecord.create).not.toHaveBeenCalled();
  });

  test('non-cash or non-successful payments do not create a cash review', async () => {
    const base = makeCashJob();
    const nonCash = makeCashJob({
      payment: { ...base.payment, paymentMethod: 'upi', paymentGroup: 'upi', gatewayOrderId: 'gateway_order_1' },
      paymentMode: 'CASHFREE_ONLINE'
    });
    const pending = makeCashJob({ payment: { ...base.payment, status: 'PENDING' } });

    expect(await cashSettlementService.recordManualCashSettlementReview({ job: nonCash })).toBeNull();
    expect(await cashSettlementService.recordManualCashSettlementReview({ job: pending })).toBeNull();
    expect(prisma.reconciliationRecord.create).not.toHaveBeenCalled();
  });

  test('Superadmin confirms physical cash return with exact amount; record and activity log commit together', async () => {
    const result = await cashSettlementService.confirmManualCashReturn({
      shortId: 'cashjob01',
      amount: 2,
      cashReturned: true,
      reason: 'Customer confirmed physical cash received at counter.',
      user: { id: 'admin-super-1', role: 'SUPERADMIN' }
    });

    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(tx.$executeRawUnsafe).toHaveBeenCalledWith(
      'SELECT pg_advisory_xact_lock(hashtext($1))',
      'manual_cash_return_cashjob01'
    );
    expect(tx.reconciliationRecord.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        paymentId: 'cash-payment-id',
        printJobId: 'cash-print-job-id',
        discrepancyType: 'CASH_REFUND_REQUIRES_MANUAL_SETTLEMENT',
        status: 'MANUAL_SETTLEMENT_COMPLETED',
        resolved: true,
        resolvedBy: 'admin-super-1',
        resolutionNotes: 'Customer confirmed physical cash received at counter.',
        dispatchState: 'NOT_DISPATCHED'
      })
    });
    expect(tx.activityLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        userId: 'admin-super-1',
        action: 'MANUAL_CASH_RETURN_CONFIRMED'
      })
    });
    expect(result.amount).toBe(2);
    expect(result.alreadySettled).toBe(false);
    expect(JSON.parse(result.record.details)).toMatchObject({
      physicalCashReturned: true,
      amount: 2,
      returnedBy: 'admin-super-1'
    });
  });

  test('existing open review record is resolved in place instead of creating a duplicate', async () => {
    const existing = {
      id: 'existing-open-review',
      resolved: false,
      details: JSON.stringify({ jobShortId: 'cashjob01', code: 'PRINT_SPOOLER_FAILURE' })
    };
    tx.reconciliationRecord.findFirst.mockResolvedValue(existing);

    const result = await cashSettlementService.confirmManualCashReturn({
      shortId: 'cashjob01',
      amount: 2,
      cashReturned: true,
      reason: 'Physical cash returned and confirmed by customer.',
      user: { id: 'admin-super-1', role: 'SUPERADMIN' }
    });

    expect(tx.reconciliationRecord.update).toHaveBeenCalledWith({
      where: { id: 'existing-open-review' },
      data: expect.objectContaining({
        status: 'MANUAL_SETTLEMENT_COMPLETED',
        resolved: true,
        resolutionNotes: 'Physical cash returned and confirmed by customer.'
      })
    });
    expect(tx.reconciliationRecord.create).not.toHaveBeenCalled();
    expect(result.record.id).toBe('existing-open-review');
  });

  test('repeated cash-return confirmation is idempotent', async () => {
    const alreadySettled = {
      id: 'completed-review',
      resolved: true,
      status: 'MANUAL_SETTLEMENT_COMPLETED',
      details: JSON.stringify({ physicalCashReturned: true })
    };
    tx.reconciliationRecord.findFirst.mockResolvedValue(alreadySettled);

    const result = await cashSettlementService.confirmManualCashReturn({
      shortId: 'cashjob01',
      amount: 2,
      cashReturned: true,
      reason: 'Repeat confirmation after prior success.',
      user: { id: 'admin-super-1', role: 'SUPERADMIN' }
    });

    expect(result.alreadySettled).toBe(true);
    expect(result.record).toBe(alreadySettled);
    expect(tx.reconciliationRecord.create).not.toHaveBeenCalled();
    expect(tx.reconciliationRecord.update).not.toHaveBeenCalled();
    expect(tx.activityLog.create).not.toHaveBeenCalled();
  });

  test('rejects wrong amount, missing cash confirmation, and non-Superadmin before writing', async () => {
    await expect(cashSettlementService.confirmManualCashReturn({
      shortId: 'cashjob01',
      amount: 3,
      cashReturned: true,
      reason: 'Cash was returned to customer.',
      user: { id: 'admin-super-1', role: 'SUPERADMIN' }
    })).rejects.toMatchObject({ statusCode: 400 });

    await expect(cashSettlementService.confirmManualCashReturn({
      shortId: 'cashjob01',
      amount: 2,
      cashReturned: false,
      reason: 'Cash was not returned yet.',
      user: { id: 'admin-super-1', role: 'SUPERADMIN' }
    })).rejects.toMatchObject({ statusCode: 400 });

    await expect(cashSettlementService.confirmManualCashReturn({
      shortId: 'cashjob01',
      amount: 2,
      cashReturned: true,
      reason: 'Cash was returned to customer.',
      user: { id: 'staff-1', role: 'STAFF' }
    })).rejects.toMatchObject({ statusCode: 403 });

    // The wrong-amount case must read the server-authoritative payment inside
    // a transaction, but no reconciliation or activity write may occur.
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(tx.reconciliationRecord.create).not.toHaveBeenCalled();
    expect(tx.reconciliationRecord.update).not.toHaveBeenCalled();
    expect(tx.activityLog.create).not.toHaveBeenCalled();
  });

  test('does not settle jobs that are not FAILED or not cash-at-counter', async () => {
    tx.printJob.findUnique
      .mockResolvedValueOnce(makeCashJob({ status: 'PRINTING' }))
      .mockResolvedValueOnce(makeCashJob({
        paymentMode: 'CASHFREE_ONLINE',
        payment: { ...makeCashJob().payment, paymentMethod: 'upi', paymentGroup: 'upi', gatewayOrderId: 'gateway-order-1' }
      }));

    await expect(cashSettlementService.confirmManualCashReturn({
      shortId: 'cashjob01',
      amount: 2,
      cashReturned: true,
      reason: 'Physical cash was returned.',
      user: { id: 'admin-super-1', role: 'SUPERADMIN' }
    })).rejects.toMatchObject({ statusCode: 409 });

    await expect(cashSettlementService.confirmManualCashReturn({
      shortId: 'cashjob01',
      amount: 2,
      cashReturned: true,
      reason: 'Physical cash was returned.',
      user: { id: 'admin-super-1', role: 'SUPERADMIN' }
    })).rejects.toMatchObject({ statusCode: 409 });

    expect(tx.reconciliationRecord.create).not.toHaveBeenCalled();
    expect(tx.activityLog.create).not.toHaveBeenCalled();
  });
});
