const prisma = require('../src/utils/prisma');
const cashfreeGateway = require('../src/services/cashfreeGateway.adapter');
const refundService = require('../src/services/refund.service');

jest.mock('../src/utils/prisma', () => ({
  refund: {
    findUnique: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
    findMany: jest.fn()
  },
  payment: {
    findUnique: jest.fn(),
    update: jest.fn()
  },
  transaction: {
    create: jest.fn()
  },
  reconciliationRecord: {
    updateMany: jest.fn()
  },
  $transaction: jest.fn(),
  $executeRawUnsafe: jest.fn()
}));

jest.mock('../src/services/cashfreeGateway.adapter', () => ({
  createRefund: jest.fn()
}));

jest.mock('../src/services/invoice.service', () => ({
  issueCreditNoteForInvoice: jest.fn().mockResolvedValue({})
}));

describe('WP-15 cash refund / Cashfree gateway boundary', () => {
  const cashPayment = {
    id: 'cash-pay-001',
    amount: 2,
    currency: 'INR',
    status: 'SUCCESS',
    paymentMethod: 'cash',
    paymentGroup: 'cash',
    gatewayOrderId: 'cash_order_4db78f8d_1795929264588',
    gatewayPaymentId: null,
    refunds: [],
    printJobs: [{ id: 'cash-job-001', invoice: null, machine: { id: 'machine-001' } }]
  };

  beforeEach(() => {
    jest.clearAllMocks();

    const createdRefund = {
      id: 'cash-refund-test-001',
      paymentId: cashPayment.id,
      amount: 2,
      status: 'PROCESSING',
      gatewayRefundId: 'ref_cash_order_test'
    };
    const txMock = {
      $executeRawUnsafe: jest.fn().mockResolvedValue(undefined),
      refund: {
        findUnique: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn().mockImplementation(async ({ data }) => ({ id: createdRefund.id, ...data })),
        update: jest.fn().mockImplementation(async ({ data }) => ({
          ...createdRefund,
          ...data
        }))
      },
      transaction: {
        create: jest.fn().mockResolvedValue({ id: 'cash-tx-test-001' })
      },
      payment: {
        update: jest.fn().mockResolvedValue({ id: cashPayment.id, status: 'PARTIALLY_REFUNDED' })
      },
      reconciliationRecord: {
        updateMany: jest.fn().mockResolvedValue({ count: 0 })
      }
    };
    prisma.$transaction.mockImplementation(async callback => callback(txMock));
    cashfreeGateway.createRefund.mockResolvedValue({
      success: false,
      status: 'FAILED',
      error: 'Test gateway rejection',
      rawResponse: { error: 'Test gateway rejection' }
    });
  });

  test.each(['SUCCESS', 'PROCESSING'])(
    'blocks an existing %s idempotency record for a cash payment before returning it',
    async (status) => {
      const idempotencyKey = `existing-cash-${status.toLowerCase()}-refund`;
      prisma.refund.findUnique.mockResolvedValue({
        id: `cash-refund-${status.toLowerCase()}-001`,
        idempotencyKey,
        paymentId: cashPayment.id,
        status,
        retryEligible: false,
        payment: cashPayment
      });

      await expect(refundService.createRefund({
        paymentId: cashPayment.id,
        idempotencyKey,
        amount: 2,
        reason: 'Idempotency early-return guard test'
      })).rejects.toMatchObject({ statusCode: 400 });

      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(cashfreeGateway.createRefund).not.toHaveBeenCalled();
    }
  );

  test('blocks an existing PROCESSING idempotency record when legacy linked PrintJob marks CASH_AT_COUNTER', async () => {
    const idempotencyKey = 'legacy-cash-processing-refund';
    prisma.refund.findUnique.mockResolvedValue({
      id: 'legacy-cash-refund-001',
      idempotencyKey,
      paymentId: cashPayment.id,
      status: 'PROCESSING',
      retryEligible: false,
      payment: {
        ...cashPayment,
        paymentMethod: null,
        paymentGroup: null,
        gatewayOrderId: 'legacy_order_without_gateway_marker',
        printJobs: [{ id: 'legacy-cash-job-001', paymentMode: 'CASH_AT_COUNTER' }]
      }
    });

    await expect(refundService.createRefund({
      paymentId: cashPayment.id,
      idempotencyKey,
      amount: 2
    })).rejects.toMatchObject({ statusCode: 400 });

    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(cashfreeGateway.createRefund).not.toHaveBeenCalled();
  });

  test('manual refund request for CASH payment is rejected before DB mutation or gateway dispatch', async () => {
    prisma.refund.findUnique.mockResolvedValue(null);
    prisma.payment.findUnique.mockResolvedValue(cashPayment);

    await expect(refundService.createRefund({
      paymentId: cashPayment.id,
      amount: 2,
      reason: 'Operator-approved cash return'
    })).rejects.toMatchObject({ statusCode: 400 });

    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(cashfreeGateway.createRefund).not.toHaveBeenCalled();
  });

  test('blocks legacy payment rows when the linked PrintJob records CASH_AT_COUNTER mode', async () => {
    prisma.refund.findUnique.mockResolvedValue(null);
    prisma.payment.findUnique.mockResolvedValue({
      ...cashPayment,
      paymentMethod: null,
      paymentGroup: null,
      gatewayOrderId: 'legacy_order_without_gateway_marker',
      printJobs: [{ id: 'cash-job-legacy', paymentMode: 'CASH_AT_COUNTER', invoice: null, machine: { id: 'machine-001' } }]
    });

    await expect(refundService.createRefund({
      paymentId: cashPayment.id,
      amount: 2,
      reason: 'Legacy cash-mode guard test'
    })).rejects.toMatchObject({ statusCode: 400 });

    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(cashfreeGateway.createRefund).not.toHaveBeenCalled();
  });

  test('automated crash-recovery refund for CASH payment is rejected before gateway dispatch', async () => {
    const idempotencyKey = 'auto_recovery_cash-job-001_cash-pay-001';
    prisma.refund.findUnique.mockResolvedValue(null);
    prisma.payment.findUnique.mockResolvedValue(cashPayment);

    await expect(refundService.createRefund({
      paymentId: cashPayment.id,
      reason: 'Automated crash recovery refund: print job stuck in PRINTING for >15 minutes',
      idempotencyKey,
      initiatedBy: 'SYSTEM'
    })).rejects.toMatchObject({ statusCode: 400 });

    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(cashfreeGateway.createRefund).not.toHaveBeenCalled();
  });

  test('retry of an existing FAILED cash refund never dispatches to Cashfree', async () => {
    const idempotencyKey = 'auto_recovery_cash-job-001_cash-pay-001';
    prisma.refund.findUnique.mockResolvedValueOnce({
      id: 'cash-refund-failed-001',
      idempotencyKey,
      paymentId: cashPayment.id,
      amount: 2,
      status: 'FAILED',
      retryEligible: true,
      payment: cashPayment
    });
    prisma.payment.findUnique.mockResolvedValue(cashPayment);

    await expect(refundService.createRefund({
      paymentId: cashPayment.id,
      amount: 2,
      reason: 'Retry guard regression test',
      idempotencyKey,
      initiatedBy: 'SYSTEM_RETRY'
    })).rejects.toMatchObject({ statusCode: 400 });

    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(cashfreeGateway.createRefund).not.toHaveBeenCalled();
  });
});
