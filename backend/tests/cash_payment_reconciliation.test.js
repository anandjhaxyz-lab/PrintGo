jest.mock('../src/utils/prisma', () => ({
  payment: { findMany: jest.fn() },
  refund: { findMany: jest.fn() },
  paymentEvent: { groupBy: jest.fn() },
  reconciliationRecord: {
    findFirst: jest.fn(),
    create: jest.fn()
  }
}));

jest.mock('../src/services/cashfreeGateway.adapter', () => ({
  getOrderPayments: jest.fn(),
  getRefundDetails: jest.fn()
}));

jest.mock('../src/services/invoice.service', () => ({
  issueCreditNoteForInvoice: jest.fn()
}));

const prisma = require('../src/utils/prisma');
const cashfreeGateway = require('../src/services/cashfreeGateway.adapter');
const reconciliationService = require('../src/services/reconciliation.service');

describe('Cash-at-counter financial reconciliation', () => {
  const payment = {
    id: 'cash-payment-1',
    amount: 2,
    currency: 'INR',
    status: 'SUCCESS',
    paymentMethod: 'cash',
    gatewayOrderId: 'cash_order_4db78f8d_1795929264588',
    transactions: [{ action: 'CASH_PAYMENT_CONFIRMATION' }],
    refunds: [],
    printJobs: [{
      id: 'cash-job-1',
      paymentMode: 'CASH_AT_COUNTER',
      invoice: null
    }]
  };

  const refund = {
    id: 'cash-refund-failed-1',
    paymentId: payment.id,
    printJobId: 'cash-job-1',
    amount: 2,
    status: 'FAILED',
    failureReason: 'Order Reference Id does not exist',
    payment,
    creditNotes: []
  };

  beforeEach(() => {
    jest.clearAllMocks();
    prisma.payment.findMany.mockResolvedValue([payment]);
    prisma.refund.findMany.mockResolvedValue([refund]);
    prisma.paymentEvent.groupBy.mockResolvedValue([]);
    prisma.reconciliationRecord.findFirst.mockResolvedValue(null);
    prisma.reconciliationRecord.create.mockImplementation(async ({ data }) => ({
      id: 'cash-manual-review-1',
      ...data
    }));
  });

  test('does not call Cashfree and creates manual cash-settlement reconciliation', async () => {
    const result = await reconciliationService.runReconciliation({ dryRun: false });

    expect(cashfreeGateway.getOrderPayments).not.toHaveBeenCalled();
    expect(cashfreeGateway.getRefundDetails).not.toHaveBeenCalled();
    expect(prisma.reconciliationRecord.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        paymentId: payment.id,
        refundId: refund.id,
        printJobId: refund.printJobId,
        status: 'MANUAL_REVIEW_REQUIRED',
        discrepancyType: 'CASH_REFUND_REQUIRES_MANUAL_SETTLEMENT'
      })
    });
    expect(result.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({
        discrepancyType: 'CASH_REFUND_REQUIRES_MANUAL_SETTLEMENT'
      })
    ]));
  });

  test('dry-run reports cash settlement requirement without writing a record', async () => {
    const result = await reconciliationService.runReconciliation({ dryRun: true });

    expect(cashfreeGateway.getOrderPayments).not.toHaveBeenCalled();
    expect(cashfreeGateway.getRefundDetails).not.toHaveBeenCalled();
    expect(prisma.reconciliationRecord.create).not.toHaveBeenCalled();
    expect(result.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({
        discrepancyType: 'CASH_REFUND_REQUIRES_MANUAL_SETTLEMENT',
        dryRun: true
      })
    ]));
  });
});