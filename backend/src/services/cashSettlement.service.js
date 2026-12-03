const prisma = require('../utils/prisma');
const AppError = require('../utils/AppError');

const CASH_SETTLEMENT_DISCREPANCY = 'CASH_REFUND_REQUIRES_MANUAL_SETTLEMENT';

const isCashAtCounterPayment = (job) => {
  const payment = job?.payment || {};
  const paymentMode = String(job?.paymentMode || '').trim().toUpperCase();
  const paymentMethod = String(payment.paymentMethod || '').trim().toLowerCase();
  const paymentGroup = String(payment.paymentGroup || '').trim().toLowerCase();
  const gatewayOrderId = String(payment.gatewayOrderId || '').trim().toLowerCase();

  return paymentMode === 'CASH_AT_COUNTER' ||
    paymentMethod === 'cash' ||
    paymentGroup === 'cash' ||
    gatewayOrderId.startsWith('cash_order_');
};

/**
 * Persist one operator-review record when a paid cash-at-counter job fails
 * before physical dispatch. This path deliberately creates no Refund row.
 */
const recordManualCashSettlementReview = async ({ job, code, reason, prismaClient = prisma } = {}) => {
  if (
    !job?.id ||
    !job?.shortId ||
    !job?.paymentId ||
    job.status !== 'FAILED' ||
    job.payment?.status !== 'SUCCESS' ||
    !isCashAtCounterPayment(job)
  ) {
    return null;
  }

  const where = {
    paymentId: job.paymentId,
    printJobId: job.id,
    discrepancyType: CASH_SETTLEMENT_DISCREPANCY,
    resolved: false
  };
  const existing = await prismaClient.reconciliationRecord.findFirst({ where });
  if (existing) return { record: existing, created: false };

  const record = await prismaClient.reconciliationRecord.create({
    data: {
      paymentId: job.paymentId,
      printJobId: job.id,
      status: 'MANUAL_REVIEW_REQUIRED',
      discrepancyType: CASH_SETTLEMENT_DISCREPANCY,
      details: JSON.stringify({
        jobShortId: job.shortId,
        code: code || 'PRINT_SPOOLER_FAILURE',
        reason: reason || 'Printer Agent could not submit the document.',
        amount: Number(job.payment.amount),
        currency: job.payment.currency || 'INR',
        paymentMethod: job.payment.paymentMethod || null,
        paymentGroup: job.payment.paymentGroup || null,
        paymentMode: job.paymentMode || null,
        gatewayOrderId: job.payment.gatewayOrderId || null,
        message: 'Cash was collected at the counter. Verify whether the customer has received a physical cash return; do not issue a Cashfree refund.'
      }),
      resolved: false,
      dispatchState: 'NOT_DISPATCHED'
    }
  });

  return { record, created: true };
};

const parseExistingDetails = (details) => {
  if (!details) return {};
  if (typeof details === 'object' && !Array.isArray(details)) return details;
  try {
    const parsed = JSON.parse(details);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : { priorDetails: details };
  } catch {
    return { priorDetails: String(details) };
  }
};

/**
 * Confirm the physical cash return for a FAILED cash-at-counter job.
 * The original successful cash collection remains immutable; this creates or
 * closes a reconciliation record and an activity log inside one DB transaction.
 * It never creates a Refund, calls Cashfree, changes Payment status, or retries printing.
 */
const confirmManualCashReturn = async ({
  shortId,
  amount,
  cashReturned,
  reason,
  user,
  prismaClient = prisma
} = {}) => {
  const cleanShortId = typeof shortId === 'string' ? shortId.trim() : '';
  const resolutionNotes = typeof reason === 'string' ? reason.trim() : '';
  const passedAmount = Number(amount);

  if (!cleanShortId) throw new AppError('Job shortId is required', 400);
  if (user?.role !== 'SUPERADMIN' || !user?.id) {
    throw new AppError('Only an authenticated Superadmin can record a manual cash return', 403);
  }
  if (cashReturned !== true) {
    throw new AppError('Explicit confirmation that physical cash was returned is required', 400);
  }
  if (!Number.isFinite(passedAmount) || passedAmount <= 0) {
    throw new AppError('A valid cash return amount greater than zero is required', 400);
  }
  if (resolutionNotes.length < 10 || resolutionNotes.length > 500) {
    throw new AppError('A cash return reason between 10 and 500 characters is required', 400);
  }

  return prismaClient.$transaction(async (tx) => {
    // Serialize repeat clicks/retries for the same job without touching payment state.
    if (typeof tx.$executeRawUnsafe === 'function') {
      await tx.$executeRawUnsafe(
        'SELECT pg_advisory_xact_lock(hashtext($1))',
        'manual_cash_return_' + cleanShortId
      );
    }

    const job = await tx.printJob.findUnique({
      where: { shortId: cleanShortId },
      include: { payment: true }
    });
    if (!job) throw new AppError('Print job not found', 404);
    if (job.status !== 'FAILED') {
      throw new AppError('Manual cash return can only be recorded for a FAILED print job', 409);
    }
    if (!job.paymentId || job.payment?.status !== 'SUCCESS') {
      throw new AppError('The original cash payment is not in SUCCESS state', 409);
    }
    if (!isCashAtCounterPayment(job)) {
      throw new AppError('This print job is not a cash-at-counter payment', 409);
    }

    const authoritativeAmount = Number(job.payment.amount);
    const passedCents = Math.round(passedAmount * 100);
    const authoritativeCents = Math.round(authoritativeAmount * 100);
    if (!Number.isFinite(authoritativeAmount) || authoritativeAmount <= 0 || passedCents !== authoritativeCents) {
      throw new AppError('Cash return amount does not match the original server-recorded payment amount', 400);
    }

    const existing = await tx.reconciliationRecord.findFirst({
      where: {
        paymentId: job.paymentId,
        printJobId: job.id,
        discrepancyType: CASH_SETTLEMENT_DISCREPANCY
      },
      orderBy: { createdAt: 'desc' }
    });

    if (existing?.resolved) {
      const existingDetails = parseExistingDetails(existing.details);
      if (existing.status === 'MANUAL_SETTLEMENT_COMPLETED' && existingDetails.physicalCashReturned === true) {
        return {
          shortId: job.shortId,
          amount: authoritativeAmount,
          currency: job.payment.currency || 'INR',
          record: existing,
          alreadySettled: true
        };
      }
      throw new AppError('A cash settlement record for this job is already resolved; inspect its audit notes before making another entry', 409);
    }

    const now = new Date();
    const details = {
      ...parseExistingDetails(existing?.details),
      jobShortId: job.shortId,
      settlementType: 'MANUAL_CASH_RETURN',
      amount: authoritativeAmount,
      currency: job.payment.currency || 'INR',
      paymentMethod: job.payment.paymentMethod || null,
      paymentGroup: job.payment.paymentGroup || null,
      paymentMode: job.paymentMode || null,
      gatewayOrderId: job.payment.gatewayOrderId || null,
      physicalCashReturned: true,
      returnReason: resolutionNotes,
      returnedBy: user.id,
      returnedAt: now.toISOString(),
      dispatchState: 'NOT_DISPATCHED'
    };

    const recordData = {
      status: 'MANUAL_SETTLEMENT_COMPLETED',
      details: JSON.stringify(details),
      resolved: true,
      resolvedAt: now,
      resolvedBy: user.id,
      resolutionNotes,
      dispatchState: 'NOT_DISPATCHED'
    };

    const record = existing
      ? await tx.reconciliationRecord.update({
          where: { id: existing.id },
          data: recordData
        })
      : await tx.reconciliationRecord.create({
          data: {
            paymentId: job.paymentId,
            printJobId: job.id,
            discrepancyType: CASH_SETTLEMENT_DISCREPANCY,
            ...recordData
          }
        });

    await tx.activityLog.create({
      data: {
        userId: user.id,
        machineId: job.machineId || null,
        action: 'MANUAL_CASH_RETURN_CONFIRMED',
        details: JSON.stringify({
          jobShortId: job.shortId,
          paymentId: job.paymentId,
          reconciliationRecordId: record.id,
          amount: authoritativeAmount,
          currency: job.payment.currency || 'INR',
          reason: resolutionNotes
        })
      }
    });

    return {
      shortId: job.shortId,
      amount: authoritativeAmount,
      currency: job.payment.currency || 'INR',
      record,
      alreadySettled: false
    };
  }, { isolationLevel: 'Serializable' });
};

module.exports = {
  CASH_SETTLEMENT_DISCREPANCY,
  isCashAtCounterPayment,
  recordManualCashSettlementReview,
  confirmManualCashReturn
};
