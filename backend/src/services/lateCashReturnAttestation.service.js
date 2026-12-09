const prisma = require('../utils/prisma');
const AppError = require('../utils/AppError');

const ACTION = 'CASH_RETURN_LATE_ATTESTATION_RECORDED';
const TARGET = Object.freeze({
  shortId: 'e55f09cc',
  printJobId: '4e4f976d-25c4-4257-866a-e11ed62992cd',
  paymentId: '5ff88db0-40d2-4d42-8417-71763cc1f314',
  reconciliationRecordId: '264d1ae0-f855-41d0-af87-e247156658ad',
  amount: 2,
  currency: 'INR'
});

const hasConsistentCashPaymentIndicators = (payment) => {
  const paymentMethod = String(payment?.paymentMethod || '').trim().toLowerCase();
  const paymentGroup = String(payment?.paymentGroup || '').trim().toLowerCase();
  const gatewayOrderId = String(payment?.gatewayOrderId || '').trim().toLowerCase();

  // Any populated indicator that contradicts cash-at-counter is a hard reject.
  if (paymentMethod && paymentMethod !== 'cash') return false;
  if (paymentGroup && paymentGroup !== 'cash') return false;
  if (gatewayOrderId && !gatewayOrderId.startsWith('cash_order_')) return false;

  // Require at least one authoritative cash indicator; do not infer from absence.
  return paymentMethod === 'cash' ||
    paymentGroup === 'cash' ||
    gatewayOrderId.startsWith('cash_order_');
};

const parseDetails = (value) => {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(value || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
};

/**
 * Adds a supplemental, current-time attestation to the ActivityLog only.
 * It is deliberately restricted to the single reviewed historical case.
 * No payment, job, reconciliation, refund, dispatch, or gateway state is changed.
 */
const recordLateCashReturnAttestation = async ({
  shortId,
  confirmationShortId,
  reason,
  user,
  prismaClient = prisma
} = {}) => {
  const cleanShortId = typeof shortId === 'string' ? shortId.trim() : '';
  const typedShortId = typeof confirmationShortId === 'string' ? confirmationShortId.trim() : '';
  const operatorReason = typeof reason === 'string' ? reason.trim() : '';

  if (user?.role !== 'SUPERADMIN' || typeof user?.id !== 'string' || !user.id.trim()) {
    throw new AppError('Only an authenticated Superadmin can record this attestation', 403);
  }
  if (cleanShortId !== TARGET.shortId || typedShortId !== TARGET.shortId) {
    throw new AppError('The exact historical job short ID must be entered to confirm this attestation', 400);
  }
  if (operatorReason.length < 10 || operatorReason.length > 500) {
    throw new AppError('An operator reason between 10 and 500 characters is required', 400);
  }

  return prismaClient.$transaction(async (tx) => {
    const lockKey = 'late_cash_return_attestation_' + TARGET.printJobId;
    if (typeof tx.$queryRawUnsafe !== 'function') {
      throw new AppError('Database advisory-lock support is required; attestation was not recorded', 503);
    }
    await tx.$queryRawUnsafe('SELECT pg_advisory_xact_lock(hashtext($1))::text AS lock_result', lockKey);

    const job = await tx.printJob.findUnique({
      where: { shortId: TARGET.shortId },
      include: { payment: true }
    });
    if (
      !job ||
      job.id !== TARGET.printJobId ||
      job.paymentId !== TARGET.paymentId ||
      job.status !== 'FAILED' ||
      !job.payment ||
      job.payment.id !== TARGET.paymentId ||
      job.payment.status !== 'SUCCESS' ||
      Number(job.payment.amount) !== TARGET.amount ||
      job.payment.type !== 'PRINT_JOB' ||
      job.payment.currency !== TARGET.currency ||
      !hasConsistentCashPaymentIndicators(job.payment) ||
      String(job.paymentMode || '').trim().toUpperCase() !== 'CASH_AT_COUNTER'
    ) {
      throw new AppError('Historical job/payment facts do not match the approved cash-return case', 409);
    }

    const reconciliation = await tx.reconciliationRecord.findUnique({
      where: { id: TARGET.reconciliationRecordId }
    });
    if (
      !reconciliation ||
      reconciliation.id !== TARGET.reconciliationRecordId ||
      reconciliation.printJobId !== TARGET.printJobId ||
      reconciliation.paymentId !== TARGET.paymentId ||
      reconciliation.status !== 'MANUAL_REVIEW_REQUIRED' ||
      reconciliation.resolved !== true ||
      reconciliation.dispatchState !== 'NOT_DISPATCHED'
    ) {
      throw new AppError('The existing resolved reconciliation record does not match the approved historical case', 409);
    }

    const originalDetails = parseDetails(reconciliation.details);
    const originalNotes = String(reconciliation.resolutionNotes || '');
    const notesConfirmReturn = /customer confirmed to have received\s*[^0-9\s]?\s*2\s*cash refund at the counter/i.test(originalNotes);
    const detailsConfirmReturn = originalDetails.physicalCashReturned === true ||
      /cash refund at the counter/i.test(String(originalDetails.message || ''));
    if (!notesConfirmReturn && !detailsConfirmReturn) {
      throw new AppError('Existing reconciliation evidence does not document the physical cash return', 409);
    }

    const existing = await tx.activityLog.findFirst({
      where: {
        action: ACTION,
        details: { contains: TARGET.printJobId }
      }
    });
    if (existing) {
      throw new AppError('A late cash-return attestation already exists for this job', 409);
    }

    const attestedAt = new Date();
    const eventDetails = {
      eventType: ACTION,
      attestationType: 'LATE_OPERATOR_ATTESTATION',
      jobShortId: TARGET.shortId,
      printJobId: TARGET.printJobId,
      paymentId: TARGET.paymentId,
      reconciliationRecordId: TARGET.reconciliationRecordId,
      amount: TARGET.amount,
      currency: TARGET.currency,
      paymentMethod: 'CASH_AT_COUNTER',
      physicalCashReturned: true,
      attestedAt: attestedAt.toISOString(),
      attestedBy: user.id,
      attestingRole: 'SUPERADMIN',
      reason: operatorReason,
      timestampSemantics: 'Current server time of this supplemental attestation; not the original cash-return time.'
    };

    const activity = await tx.activityLog.create({
      data: {
        userId: user.id,
        machineId: job.machineId || null,
        action: ACTION,
        details: JSON.stringify(eventDetails)
      }
    });

    return {
      action: ACTION,
      attestationType: 'LATE_OPERATOR_ATTESTATION',
      jobShortId: TARGET.shortId,
      amount: TARGET.amount,
      currency: TARGET.currency,
      attestedAt: attestedAt.toISOString(),
      activityLogId: activity.id
    };
  }, { isolationLevel: 'ReadCommitted' });
};

module.exports = { ACTION, TARGET, recordLateCashReturnAttestation };
