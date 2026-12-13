jest.mock('../src/utils/prisma', () => ({ $transaction: jest.fn() }));

const prisma = require('../src/utils/prisma');
const { ACTION, TARGETS, recordCashReturnEvidence } = require('../src/services/cashReturnEvidence.service');

const makeJob = (shortId = '0be4d0bd', overrides = {}) => ({
  id: `print-job-${shortId}`,
  shortId,
  status: 'FAILED',
  paymentId: `payment-${shortId}`,
  paymentMode: 'CASH_AT_COUNTER',
  machineId: 'machine-staging-1',
  payment: {
    id: `payment-${shortId}`,
    status: 'SUCCESS',
    type: 'PRINT_JOB',
    amount: 2,
    currency: 'INR',
    paymentMethod: 'cash',
    paymentGroup: 'cash',
    gatewayOrderId: `cash_order_${shortId}`
  },
  ...overrides
});

describe('historical cash-return evidence capture', () => {
  let tx;
  const input = (shortId = '0be4d0bd', overrides = {}) => ({
    shortId,
    confirmationShortId: shortId,
    cashReturned: true,
    returnedAt: '2026-12-12T10:00:00+05:30',
    operatorStatement: 'Operator confirms physical cash was handed back to the customer.',
    customerAcknowledgement: 'PENDING',
    user: { id: 'superadmin-1', role: 'SUPERADMIN' },
    ...overrides
  });

  beforeEach(() => {
    jest.clearAllMocks();
    tx = {
      $queryRawUnsafe: jest.fn().mockResolvedValue([]),
      printJob: { findUnique: jest.fn().mockImplementation(({ where }) => Promise.resolve(makeJob(where.shortId))) },
      activityLog: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 'cash-evidence-activity-1' })
      }
    };
    prisma.$transaction.mockImplementation(async (callback) => callback(tx));
  });

  test.each(['0be4d0bd', '2b420d8d'])('records supplemental operator evidence for approved job %s', async (shortId) => {
    const result = await recordCashReturnEvidence(input(shortId));
    expect(result).toMatchObject({
      action: ACTION,
      jobShortId: shortId,
      amount: 2,
      currency: 'INR',
      customerAcknowledgement: 'PENDING',
      settlementState: 'CUSTOMER_ACKNOWLEDGEMENT_PENDING'
    });
    expect(tx.$queryRawUnsafe).toHaveBeenCalledWith(
      'SELECT pg_advisory_xact_lock(hashtext($1))',
      `cash_return_evidence_${shortId}`
    );
    const payload = JSON.parse(tx.activityLog.create.mock.calls[0][0].data.details);
    expect(payload).toMatchObject({
      eventType: ACTION,
      attestationType: 'HISTORICAL_CASH_RETURN_EVIDENCE',
      jobShortId: shortId,
      amount: 2,
      physicalCashReturned: true,
      customerAcknowledgement: 'PENDING',
      settlementState: 'CUSTOMER_ACKNOWLEDGEMENT_PENDING'
    });
    expect(payload.originalReturnAt).toBe('2026-12-12T04:30:00.000Z');
    expect(payload.attestedBy).toBe('superadmin-1');
  });

  test('stores customer acknowledgement only with method and evidence reference', async () => {
    const result = await recordCashReturnEvidence(input('2b420d8d', {
      customerAcknowledgement: 'CONFIRMED',
      acknowledgementMethod: 'SIGNED_RECEIPT',
      evidenceReference: 'Receipt ref SR-2026-12012'
    }));
    expect(result.settlementState).toBe('EVIDENCE_RECORDED_REQUIRES_REVIEW');
    const payload = JSON.parse(tx.activityLog.create.mock.calls[0][0].data.details);
    expect(payload).toMatchObject({
      customerAcknowledgement: 'CONFIRMED',
      acknowledgementMethod: 'SIGNED_RECEIPT',
      evidenceReference: 'Receipt ref SR-2026-12012'
    });
  });

  test('does not accept jobs outside the exact two-job historical scope', async () => {
    await expect(recordCashReturnEvidence(input('e55f09cc'))).rejects.toMatchObject({ statusCode: 400 });
    await expect(recordCashReturnEvidence(input('0be4d0bd', { confirmationShortId: '2b420d8d' })))
      .rejects.toMatchObject({ statusCode: 400 });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  test('requires Superadmin, explicit physical return and a timezone-qualified original time', async () => {
    await expect(recordCashReturnEvidence(input('0be4d0bd', { user: { id: 'staff-1', role: 'STAFF' } })))
      .rejects.toMatchObject({ statusCode: 403 });
    await expect(recordCashReturnEvidence(input('0be4d0bd', { cashReturned: false })))
      .rejects.toMatchObject({ statusCode: 400 });
    await expect(recordCashReturnEvidence(input('0be4d0bd', { returnedAt: '2026-12-12T10:00:00' })))
      .rejects.toMatchObject({ statusCode: 400 });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  test('requires evidence details when customer acknowledgement is marked confirmed', async () => {
    await expect(recordCashReturnEvidence(input('0be4d0bd', { customerAcknowledgement: 'CONFIRMED' })))
      .rejects.toMatchObject({ statusCode: 400 });
    await expect(recordCashReturnEvidence(input('0be4d0bd', {
      customerAcknowledgement: 'PENDING', acknowledgementMethod: 'EMAIL'
    }))).rejects.toMatchObject({ statusCode: 400 });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  test.each([
    ['non-failed job', { status: 'COMPLETED' }],
    ['online payment mode', { paymentMode: 'CASHFREE_ONLINE' }],
    ['non-success payment', { payment: { ...makeJob().payment, status: 'FAILED' } }],
    ['wrong payment amount', { payment: { ...makeJob().payment, amount: 3 } }],
    ['non-cash gateway', { payment: { ...makeJob().payment, paymentMethod: 'upi', paymentGroup: 'upi', gatewayOrderId: 'gateway_order_1' } }]
  ])('rejects %s without writing an audit event', async (_label, override) => {
    tx.printJob.findUnique.mockResolvedValueOnce(makeJob('0be4d0bd', override));
    await expect(recordCashReturnEvidence(input())).rejects.toMatchObject({ statusCode: 409 });
    expect(tx.activityLog.create).not.toHaveBeenCalled();
  });

  test('prevents duplicate evidence entries for the same job', async () => {
    tx.activityLog.findFirst.mockResolvedValue({ id: 'existing-evidence' });
    await expect(recordCashReturnEvidence(input())).rejects.toMatchObject({ statusCode: 409 });
    expect(tx.activityLog.create).not.toHaveBeenCalled();
  });

  test('never mutates Payment, PrintJob or ReconciliationRecord', async () => {
    await recordCashReturnEvidence(input());
    expect(tx.printJob.update).toBeUndefined();
    expect(tx.payment?.update).toBeUndefined();
    expect(tx.reconciliationRecord).toBeUndefined();
    expect(tx.activityLog.create).toHaveBeenCalledTimes(1);
  });

  test('keeps the approved amount map immutable', () => {
    expect(TARGETS).toEqual({
      '0be4d0bd': { amount: 2, currency: 'INR' },
      '2b420d8d': { amount: 2, currency: 'INR' }
    });
  });
});
