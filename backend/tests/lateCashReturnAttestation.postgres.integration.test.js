const crypto = require('crypto');
const { PrismaClient } = require('@prisma/client');
const { ACTION, TARGET, recordLateCashReturnAttestation } = require('../src/services/lateCashReturnAttestation.service');

function assertDisposableDatabaseUrl() {
  const raw = process.env.DATABASE_URL;
  if (!raw) throw new Error('DATABASE_URL is required for this integration test.');
  const parsed = new URL(raw);
  const databaseName = parsed.pathname.replace(/^\//, '').split('?')[0];
  if (!['127.0.0.1', 'localhost'].includes(parsed.hostname) ||
      String(parsed.port) !== '5433' || databaseName !== 'printgo_disposable_target') {
    throw new Error('Safety stop: this test may run only on local printgo_disposable_target:5433.');
  }
}

describe('Late cash-return attestation: real PostgreSQL advisory-lock integration', () => {
  let prisma;
  let userId;
  let documentId;
  let baselineJob;
  let baselinePayment;
  let baselineReconciliation;
  let createdActivityLogId;
  const ownedFixtures = { user: false, payment: false, document: false, job: false, reconciliation: false };
  const input = () => ({
    shortId: TARGET.shortId,
    confirmationShortId: TARGET.shortId,
    reason: 'Disposable PostgreSQL concurrency verification.',
    user: { id: userId, role: 'SUPERADMIN' },
    prismaClient: prisma
  });

  beforeAll(async () => {
    assertDisposableDatabaseUrl();
    prisma = new PrismaClient();
    const [existingJob, existingPayment, existingReconciliation] = await Promise.all([
      prisma.printJob.findUnique({ where: { id: TARGET.printJobId } }),
      prisma.payment.findUnique({ where: { id: TARGET.paymentId } }),
      prisma.reconciliationRecord.findUnique({ where: { id: TARGET.reconciliationRecordId } })
    ]);
    if (existingJob || existingPayment || existingReconciliation) {
      throw new Error('Safety stop: target fixture IDs already exist in the disposable database.');
    }

    userId = crypto.randomUUID();
    documentId = crypto.randomUUID();
    await prisma.user.create({ data: {
      id: userId,
      email: `pr56-attestation-${userId}@example.invalid`,
      password: 'disposable-test-only',
      name: 'PR56 Disposable Test Operator',
      role: 'SUPERADMIN'
    } });
    ownedFixtures.user = true;
    await prisma.payment.create({ data: {
      id: TARGET.paymentId,
      amount: TARGET.amount,
      currency: TARGET.currency,
      status: 'SUCCESS',
      type: 'PRINT_JOB',
      paymentMethod: 'cash',
      paymentGroup: 'cash',
      gatewayOrderId: `cash_order_${TARGET.shortId}`
    } });
    ownedFixtures.payment = true;
    await prisma.document.create({ data: {
      id: documentId,
      originalName: 'pr56-disposable.pdf',
      filename: 'pr56-disposable.pdf',
      mimetype: 'application/pdf',
      size: 128,
      pages: 1
    } });
    ownedFixtures.document = true;
    baselineJob = await prisma.printJob.create({ data: {
      id: TARGET.printJobId,
      shortId: TARGET.shortId,
      status: 'FAILED',
      cost: TARGET.amount,
      documentId,
      paymentId: TARGET.paymentId,
      paymentMode: 'CASH_AT_COUNTER'
    } });
    ownedFixtures.job = true;
    baselinePayment = await prisma.payment.findUnique({ where: { id: TARGET.paymentId } });
    baselineReconciliation = await prisma.reconciliationRecord.create({ data: {
      id: TARGET.reconciliationRecordId,
      printJobId: TARGET.printJobId,
      paymentId: TARGET.paymentId,
      status: 'MANUAL_REVIEW_REQUIRED',
      resolved: true,
      dispatchState: 'NOT_DISPATCHED',
      resolutionNotes: 'Customer confirmed to have received 2 cash refund at the counter.',
      details: JSON.stringify({ physicalCashReturned: true })
    } });
    ownedFixtures.reconciliation = true;
  }, 20000);

  afterAll(async () => {
    if (!prisma) return;
    try {
      if (createdActivityLogId) {
        await prisma.activityLog.deleteMany({ where: { id: createdActivityLogId, action: ACTION } });
      }
      if (ownedFixtures.reconciliation) {
        await prisma.reconciliationRecord.deleteMany({ where: { id: TARGET.reconciliationRecordId } });
      }
      if (ownedFixtures.job) {
        await prisma.printJob.deleteMany({ where: { id: TARGET.printJobId } });
      }
      if (ownedFixtures.document && documentId) {
        await prisma.document.deleteMany({ where: { id: documentId } });
      }
      if (ownedFixtures.payment) {
        await prisma.payment.deleteMany({ where: { id: TARGET.paymentId } });
      }
      if (ownedFixtures.user && userId) {
        await prisma.user.deleteMany({ where: { id: userId } });
      }
    } finally {
      await prisma.$disconnect();
    }
  }, 20000);

  test('two real concurrent service calls create exactly one ActivityLog and preserve source records', async () => {
    const beforeJob = await prisma.printJob.findUnique({ where: { id: TARGET.printJobId } });
    const beforePayment = await prisma.payment.findUnique({ where: { id: TARGET.paymentId } });
    const beforeReconciliation = await prisma.reconciliationRecord.findUnique({ where: { id: TARGET.reconciliationRecordId } });

    const outcomes = await Promise.allSettled([
      recordLateCashReturnAttestation(input()),
      recordLateCashReturnAttestation(input())
    ]);

    const successfulOutcome = outcomes.find((item) => item.status === 'fulfilled');
    if (successfulOutcome) createdActivityLogId = successfulOutcome.value.activityLogId;
    expect(outcomes.filter((item) => item.status === 'fulfilled')).toHaveLength(1);
    expect(outcomes.filter((item) => item.status === 'rejected')).toHaveLength(1);
    expect(outcomes.find((item) => item.status === 'rejected').reason).toMatchObject({ statusCode: 409 });

    const events = await prisma.activityLog.findMany({
      where: { action: ACTION, details: { contains: TARGET.printJobId } }
    });
    expect(events).toHaveLength(1);
    expect(JSON.parse(events[0].details)).toMatchObject({
      printJobId: TARGET.printJobId,
      paymentId: TARGET.paymentId,
      reconciliationRecordId: TARGET.reconciliationRecordId,
      physicalCashReturned: true,
      attestedBy: userId
    });

    expect(await prisma.printJob.findUnique({ where: { id: TARGET.printJobId } })).toEqual(beforeJob);
    expect(await prisma.payment.findUnique({ where: { id: TARGET.paymentId } })).toEqual(beforePayment);
    expect(await prisma.reconciliationRecord.findUnique({ where: { id: TARGET.reconciliationRecordId } })).toEqual(beforeReconciliation);
  }, 20000);
});
