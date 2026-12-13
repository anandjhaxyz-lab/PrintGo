const prisma = require('../utils/prisma');
const AppError = require('../utils/AppError');

const ACTION = 'CASH_RETURN_EVIDENCE_ATTESTED';
const TARGETS = Object.freeze({
  '0be4d0bd': Object.freeze({ amount: 2, currency: 'INR' }),
  '2b420d8d': Object.freeze({ amount: 2, currency: 'INR' })
});
const ACKNOWLEDGEMENT_STATUSES = new Set(['CONFIRMED', 'PENDING', 'NOT_AVAILABLE']);
const ACKNOWLEDGEMENT_METHODS = new Set(['IN_PERSON', 'SIGNED_RECEIPT', 'SMS', 'EMAIL', 'OTHER']);

const hasConsistentCashIndicators = (payment) => {
  const method = String(payment?.paymentMethod || '').trim().toLowerCase();
  const group = String(payment?.paymentGroup || '').trim().toLowerCase();
  const order = String(payment?.gatewayOrderId || '').trim().toLowerCase();
  if (method && method !== 'cash') return false;
  if (group && group !== 'cash') return false;
  if (order && !order.startsWith('cash_order_')) return false;
  return method === 'cash' || group === 'cash' || order.startsWith('cash_order_');
};

const recordCashReturnEvidence = async ({
  shortId,
  confirmationShortId,
  cashReturned,
  returnedAt,
  operatorStatement,
  customerAcknowledgement,
  acknowledgementMethod,
  evidenceReference,
  user,
  prismaClient = prisma
} = {}) => {
  const cleanShortId = typeof shortId === 'string' ? shortId.trim() : '';
  const typedShortId = typeof confirmationShortId === 'string' ? confirmationShortId.trim() : '';
  const statement = typeof operatorStatement === 'string' ? operatorStatement.trim() : '';
  const acknowledgement = typeof customerAcknowledgement === 'string'
    ? customerAcknowledgement.trim().toUpperCase()
    : '';
  const method = typeof acknowledgementMethod === 'string'
    ? acknowledgementMethod.trim().toUpperCase()
    : '';
  const reference = typeof evidenceReference === 'string' ? evidenceReference.trim() : '';
  const returnDate = typeof returnedAt === 'string' ? new Date(returnedAt) : new Date(NaN);
  const target = TARGETS[cleanShortId];

  if (user?.role !== 'SUPERADMIN' || typeof user?.id !== 'string' || !user.id.trim()) {
    throw new AppError('Only an authenticated Superadmin can record historical cash-return evidence', 403);
  }
  if (!target || typedShortId !== cleanShortId) {
    throw new AppError('This job is not in the approved historical cash-return review scope, or its ID confirmation does not match', 400);
  }
  if (cashReturned !== true) {
    throw new AppError('The operator must explicitly attest that physical cash was returned', 400);
  }
  if (!Number.isFinite(returnDate.getTime()) || !/[zZ]|[+-]\d{2}:?\d{2}$/.test(returnedAt)) {
    throw new AppError('The original cash-return date and time must be a valid ISO timestamp with timezone', 400);
  }
  if (returnDate.getTime() > Date.now() + 5 * 60 * 1000) {
    throw new AppError('The original cash-return time cannot be in the future', 400);
  }
  if (statement.length < 10 || statement.length > 500) {
    throw new AppError('An operator statement between 10 and 500 characters is required', 400);
  }
  if (!ACKNOWLEDGEMENT_STATUSES.has(acknowledgement)) {
    throw new AppError('Customer acknowledgement must be CONFIRMED, PENDING, or NOT_AVAILABLE', 400);
  }
  if (acknowledgement === 'CONFIRMED') {
    if (!ACKNOWLEDGEMENT_METHODS.has(method) || reference.length < 3 || reference.length > 500) {
      throw new AppError('A valid acknowledgement method and evidence reference are required when customer acknowledgement is CONFIRMED', 400);
    }
  } else if (method || reference) {
    throw new AppError('Acknowledgement method and evidence reference may only be supplied for a CONFIRMED customer acknowledgement', 400);
  }

  return prismaClient.$transaction(async (tx) => {
    if (typeof tx.$queryRawUnsafe !== 'function') {
      throw new AppError('Database advisory-lock support is required; evidence was not recorded', 503);
    }
    const lockKey = `cash_return_evidence_${cleanShortId}`;
    await tx.$queryRawUnsafe('SELECT pg_advisory_xact_lock(hashtext($1))', lockKey);

    const job = await tx.printJob.findUnique({
      where: { shortId: cleanShortId },
      include: { payment: true }
    });
    if (
      !job ||
      job.shortId !== cleanShortId ||
      job.status !== 'FAILED' ||
      !job.paymentId ||
      !job.payment ||
      job.payment.id !== job.paymentId ||
      job.payment.status !== 'SUCCESS' ||
      job.payment.type !== 'PRINT_JOB' ||
      job.payment.currency !== target.currency ||
      Math.round(Number(job.payment.amount) * 100) !== Math.round(target.amount * 100) ||
      String(job.paymentMode || '').trim().toUpperCase() !== 'CASH_AT_COUNTER' ||
      !hasConsistentCashIndicators(job.payment)
    ) {
      throw new AppError('Live job/payment facts do not match the approved FAILED cash-at-counter review case', 409);
    }

    const existing = await tx.activityLog.findFirst({
      where: { action: ACTION, details: { contains: job.id } }
    });
    if (existing) {
      throw new AppError('Cash-return evidence has already been recorded for this job; do not overwrite the original attestation', 409);
    }

    const attestedAt = new Date();
    const payload = {
      eventType: ACTION,
      attestationType: 'HISTORICAL_CASH_RETURN_EVIDENCE',
      jobShortId: job.shortId,
      printJobId: job.id,
      paymentId: job.paymentId,
      amount: target.amount,
      currency: target.currency,
      paymentMode: 'CASH_AT_COUNTER',
      paymentStatusAtAttestation: job.payment.status,
      jobStatusAtAttestation: job.status,
      physicalCashReturned: true,
      originalReturnAt: returnDate.toISOString(),
      attestedAt: attestedAt.toISOString(),
      attestedBy: user.id,
      attestingRole: 'SUPERADMIN',
      operatorStatement: statement,
      customerAcknowledgement: acknowledgement,
      ...(acknowledgement === 'CONFIRMED' ? {
        acknowledgementMethod: method,
        evidenceReference: reference
      } : {}),
      settlementState: acknowledgement === 'CONFIRMED'
        ? 'EVIDENCE_RECORDED_REQUIRES_REVIEW'
        : 'CUSTOMER_ACKNOWLEDGEMENT_PENDING',
      timestampSemantics: 'originalReturnAt is operator-supplied historical time; attestedAt is current server time.',
      financialEffects: 'NONE: no Refund, Cashfree call, Payment update, PrintJob update, ReconciliationRecord update, or print dispatch.'
    };

    const activity = await tx.activityLog.create({
      data: {
        userId: user.id,
        machineId: job.machineId || null,
        action: ACTION,
        details: JSON.stringify(payload)
      }
    });

    return {
      action: ACTION,
      jobShortId: job.shortId,
      amount: target.amount,
      currency: target.currency,
      customerAcknowledgement: acknowledgement,
      settlementState: payload.settlementState,
      attestedAt: payload.attestedAt,
      activityLogId: activity.id
    };
  }, { isolationLevel: 'ReadCommitted' });
};

module.exports = { ACTION, TARGETS, recordCashReturnEvidence };
