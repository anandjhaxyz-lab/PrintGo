jest.mock('../src/utils/prisma', () => ({ $transaction: jest.fn() }));

const prisma = require('../src/utils/prisma');
const { ACTION, TARGET, recordLateCashReturnAttestation } = require('../src/services/lateCashReturnAttestation.service');

const job = () => ({
  id: TARGET.printJobId,
  shortId: TARGET.shortId,
  status: 'FAILED',
  paymentId: TARGET.paymentId,
  paymentMode: 'CASH_AT_COUNTER',
  machineId: 'machine-1',
  payment: {
    id: TARGET.paymentId,
    status: 'SUCCESS',
    amount: 2,
    currency: 'INR',
    type: 'PRINT_JOB',
    paymentMethod: 'cash',
    paymentGroup: 'cash',
    gatewayOrderId: 'cash_order_e55f09cc'
  }
});
const reconciliation = () => ({
  id: TARGET.reconciliationRecordId,
  printJobId: TARGET.printJobId,
  paymentId: TARGET.paymentId,
  status: 'MANUAL_REVIEW_REQUIRED',
  resolved: true,
  dispatchState: 'NOT_DISPATCHED',
  resolutionNotes: 'Customer confirmed to have received 2 cash refund at the counter. No Cashfree refund required. Physical print was not dispatched.',
  details: JSON.stringify({ message: 'Cash was collected at counter; verify whether the customer has received physical cash return.' })
});

describe('late cash-return attestation', () => {
  let tx;
  const input = () => ({
    shortId: TARGET.shortId,
    confirmationShortId: TARGET.shortId,
    reason: 'Operator confirms the historical cash return after review.',
    user: { id: 'superadmin-1', role: 'SUPERADMIN' }
  });

  beforeEach(() => {
    jest.clearAllMocks();
    tx = {
      $queryRawUnsafe: jest.fn().mockResolvedValue([]),
      printJob: { findUnique: jest.fn().mockResolvedValue(job()) },
      reconciliationRecord: { findUnique: jest.fn().mockResolvedValue(reconciliation()) },
      activityLog: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 'activity-late-1' })
      }
    };
    prisma.$transaction.mockImplementation(async (callback) => callback(tx));
  });

  test('writes one distinct supplemental ActivityLog event using current server time only', async () => {
    const before = Date.now();
    const result = await recordLateCashReturnAttestation(input());
    const after = Date.now();

    expect(result.action).toBe(ACTION);
    expect(result.attestationType).toBe('LATE_OPERATOR_ATTESTATION');
    expect(new Date(result.attestedAt).getTime()).toBeGreaterThanOrEqual(before);
    expect(new Date(result.attestedAt).getTime()).toBeLessThanOrEqual(after);
    expect(tx.$queryRawUnsafe).toHaveBeenCalledWith(
      'SELECT pg_advisory_xact_lock(hashtext($1))::text AS lock_result',
      'late_cash_return_attestation_' + TARGET.printJobId
    );
    const payload = JSON.parse(tx.activityLog.create.mock.calls[0][0].data.details);
    expect(payload).toMatchObject({
      eventType: ACTION,
      attestationType: 'LATE_OPERATOR_ATTESTATION',
      printJobId: TARGET.printJobId,
      paymentId: TARGET.paymentId,
      reconciliationRecordId: TARGET.reconciliationRecordId,
      amount: 2,
      currency: 'INR',
      physicalCashReturned: true,
      attestedBy: 'superadmin-1'
    });
    expect(tx.reconciliationRecord.update).toBeUndefined();
    expect(tx.reconciliationRecord.create).toBeUndefined();
  });

  test('rejects non-SUPERADMIN and wrong typed short ID before transaction', async () => {
    await expect(recordLateCashReturnAttestation({
      ...input(), user: { id: 'staff-1', role: 'STAFF' }
    })).rejects.toMatchObject({ statusCode: 403 });
    await expect(recordLateCashReturnAttestation({
      ...input(), confirmationShortId: 'wrong-id'
    })).rejects.toMatchObject({ statusCode: 400 });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  test('rejects job/payment/reconciliation mismatches without inserting ActivityLog', async () => {
    tx.printJob.findUnique.mockResolvedValueOnce(job()).mockResolvedValueOnce({ ...job(), status: 'COMPLETED' });
    await expect(recordLateCashReturnAttestation(input())).resolves.toMatchObject({ action: ACTION });
    await expect(recordLateCashReturnAttestation(input())).rejects.toMatchObject({ statusCode: 409 });
    expect(tx.activityLog.create).toHaveBeenCalledTimes(1);
  });

  test('rejects when the attestation already exists', async () => {
    tx.activityLog.findFirst.mockResolvedValue({ id: 'existing-event' });
    await expect(recordLateCashReturnAttestation(input())).rejects.toMatchObject({ statusCode: 409 });
    expect(tx.activityLog.create).not.toHaveBeenCalled();
  });

  test('rejects a non-PRINT_JOB payment type', async () => {
    tx.printJob.findUnique.mockResolvedValueOnce({ ...job(), payment: { ...job().payment, type: 'OTHER' } });
    await expect(recordLateCashReturnAttestation(input())).rejects.toMatchObject({ statusCode: 409 });
    expect(tx.activityLog.create).not.toHaveBeenCalled();
  });

  test('rejects missing or non-INR currency instead of assuming INR', async () => {
    tx.printJob.findUnique.mockResolvedValueOnce({ ...job(), payment: { ...job().payment, currency: null } });
    await expect(recordLateCashReturnAttestation(input())).rejects.toMatchObject({ statusCode: 409 });
    expect(tx.activityLog.create).not.toHaveBeenCalled();
  });

  test('rejects missing or invalid historical reconciliation evidence', async () => {
    tx.reconciliationRecord.findUnique.mockResolvedValue({ ...reconciliation(), resolved: false });
    await expect(recordLateCashReturnAttestation(input())).rejects.toMatchObject({ statusCode: 409 });
    expect(tx.activityLog.create).not.toHaveBeenCalled();
  });

  test('rejects invalid operator reason', async () => {
    await expect(recordLateCashReturnAttestation({ ...input(), reason: 'short' }))
      .rejects.toMatchObject({ statusCode: 400 });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  test.each([
    ['payment method contradicts cash group and order', { payment: { ...job().payment, paymentMethod: 'card' } }],
    ['payment group contradicts cash method and order', { payment: { ...job().payment, paymentGroup: 'card' } }],
    ['gateway order contradicts cash method and group', { payment: { ...job().payment, gatewayOrderId: 'gateway_order_1' } }],
    ['no cash indicator is present', { payment: { ...job().payment, paymentMethod: null, paymentGroup: null, gatewayOrderId: null } }]
  ])('rejects conflicting or absent cash indicator: %s', async (_label, override) => {
    tx.printJob.findUnique.mockResolvedValueOnce({ ...job(), ...override });
    await expect(recordLateCashReturnAttestation(input())).rejects.toMatchObject({ statusCode: 409 });
    expect(tx.activityLog.create).not.toHaveBeenCalled();
  });

  test.each([
    ['wrong amount', { payment: { ...job().payment, amount: 3 } }],
    ['wrong payment method', { payment: { ...job().payment, paymentMethod: 'card', paymentGroup: 'card', gatewayOrderId: 'gateway_order_1' } }],
    ['wrong payment mode', { paymentMode: 'ONLINE' }],
    ['wrong payment status', { payment: { ...job().payment, status: 'FAILED' } }]
  ])('rejects %s', async (_label, override) => {
    tx.printJob.findUnique.mockResolvedValueOnce({ ...job(), ...override });
    await expect(recordLateCashReturnAttestation(input())).rejects.toMatchObject({ statusCode: 409 });
    expect(tx.activityLog.create).not.toHaveBeenCalled();
  });

  test.each([
    ['wrong reconciliation status', { status: 'RESOLVED' }],
    ['wrong dispatch state', { dispatchState: 'DISPATCHED' }],
    ['wrong payment link', { paymentId: 'different-payment' }],
    ['missing cash-return evidence', { resolutionNotes: 'No evidence recorded.', details: '{}' }]
  ])('rejects %s', async (_label, override) => {
    tx.reconciliationRecord.findUnique.mockResolvedValueOnce({ ...reconciliation(), ...override });
    await expect(recordLateCashReturnAttestation(input())).rejects.toMatchObject({ statusCode: 409 });
    expect(tx.activityLog.create).not.toHaveBeenCalled();
  });

  test('propagates ActivityLog insert failure so the enclosing transaction rolls back', async () => {
    const insertError = new Error('simulated insert failure');
    tx.activityLog.create.mockRejectedValueOnce(insertError);
    await expect(recordLateCashReturnAttestation(input())).rejects.toBe(insertError);
    expect(tx.activityLog.create).toHaveBeenCalledTimes(1);
    expect(tx.reconciliationRecord.update).toBeUndefined();
    expect(tx.printJob.update).toBeUndefined();
    expect(tx.payment?.update).toBeUndefined();
  });
});
