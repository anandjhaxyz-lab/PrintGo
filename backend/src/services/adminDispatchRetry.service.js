const prisma = require('../utils/prisma');
const { validateOperatorReason } = require('../utils/stateMachine');
const { emitJobStatusChanged } = require('../utils/jobSocketEvents');
const queueService = require('./queueService');

const MAX_ATTEMPTS_FALLBACK = 3;

function failResult(statusCode, error, message, extra = {}) {
  return {
    statusCode,
    payload: {
      success: false,
      error,
      message,
      ...extra
    }
  };
}

/**
 * Roll back an authorized retry reservation ONLY if the job is still WAITING
 * and holds reservedForRetry = true. Never releases the attempt if a worker
 * has already moved the job to PRINTING or a terminal state.
 */
async function rollbackAuthorizedRetry(existingJob, cleanShortId, errorDetails, io = null) {
  const rolledBack = await prisma.$transaction(async (tx) => {
    if (existingJob.paymentId && typeof tx.$executeRawUnsafe === 'function') {
      await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext('payment_refund_${existingJob.paymentId}'))`);
    }
    const jobRollback = await tx.printJob.updateMany({
      where: {
        id: existingJob.id,
        status: 'WAITING',
        reservedForRetry: true
      },
      data: {
        status: 'FAILED',
        reservedForRetry: false
      }
    });

    if (jobRollback.count !== 1) return false;

    if (existingJob.paymentId) {
      const paymentRollback = await tx.payment.updateMany({
        where: {
          id: existingJob.paymentId,
          authorizedPrintAttempts: { gt: 0 }
        },
        data: {
          authorizedPrintAttempts: { decrement: 1 }
        }
      });
      if (paymentRollback.count !== 1) {
        throw new Error(
          `Could not release the authorized retry reservation for payment ${existingJob.paymentId}; transaction rolled back.`
        );
      }
    }

    if (tx.printHistory) {
      await tx.printHistory.create({
        data: {
          printJobId: existingJob.id,
          success: false,
          errorDetails,
          completedAt: new Date()
        }
      }).catch((historyError) => {
        console.error(`Failed to record retry rollback history for ${cleanShortId}:`, historyError.message);
      });
    }

    return true;
  });

  if (rolledBack) {
    const targetIo = io || global.io;
    if (targetIo) {
      try {
        emitJobStatusChanged(targetIo, existingJob, {
          status: 'FAILED',
          reservedForRetry: false,
          error: errorDetails
        });
      } catch (emitError) {
        console.error(`Failed to emit post-commit FAILED rollback event for job ${cleanShortId}:`, emitError.message);
      }
    }
  }

  return rolledBack;
}

/**
 * Atomically claim FAILED -> WAITING + reservedForRetry: true, reserve a
 * payment attempt under the payment_refund advisory lock, and persist audit logs.
 */
async function authorizeFailedJobRetry(existingJob, cleanShortId, sanitizedReason, currentAttempts, maxAttempts, user) {
  await prisma.$transaction(async (tx) => {
    if (existingJob.paymentId) {
      if (typeof tx.$executeRawUnsafe !== 'function') {
        const err = new Error('Payment/refund concurrency lock could not be acquired; authorized retry is blocked.');
        err.code = 'PAYMENT_NOT_CONFIRMED';
        err.statusCode = 409;
        throw err;
      }
      await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext('payment_refund_${existingJob.paymentId}'))`);

      const paymentRecord = await tx.payment.findUnique({
        where: { id: existingJob.paymentId },
        select: { id: true, status: true, authorizedPrintAttempts: true, legacyAttemptsUnknown: true }
      });

      if (!paymentRecord || paymentRecord.status !== 'SUCCESS') {
        const err = new Error(
          `Cannot retry job ${cleanShortId}: Payment status is '${paymentRecord?.status || 'NOT_FOUND'}', expected 'SUCCESS'.`
        );
        err.code = 'PAYMENT_NOT_CONFIRMED';
        err.statusCode = 400;
        throw err;
      }

      if (paymentRecord.legacyAttemptsUnknown) {
        const err = new Error(`Payment transaction ${existingJob.paymentId} has unverified legacy attempt history.`);
        err.code = 'LEGACY_ATTEMPTS_EXHAUSTED';
        err.statusCode = 409;
        throw err;
      }

      if (paymentRecord.authorizedPrintAttempts >= maxAttempts) {
        const err = new Error(`Maximum ${maxAttempts} print attempts exceeded for payment transaction ${existingJob.paymentId}.`);
        err.code = 'MAX_PRINT_ATTEMPTS_EXCEEDED';
        err.statusCode = 409;
        err.attempts = paymentRecord.authorizedPrintAttempts;
        err.maxAttempts = maxAttempts;
        throw err;
      }

      const activeRefund = await tx.refund.findFirst({
        where: {
          paymentId: existingJob.paymentId,
          status: { in: ['SUCCESS', 'PROCESSING', 'PENDING'] }
        }
      });
      if (activeRefund) {
        const err = new Error(
          `Cannot retry job ${cleanShortId}: Payment transaction ${existingJob.paymentId} has an active or completed refund.`
        );
        err.code = 'PAYMENT_ALREADY_REFUNDED';
        err.statusCode = 400;
        throw err;
      }

      const siblingJobs = await tx.printJob.findMany({
        where: { paymentId: existingJob.paymentId },
        select: { id: true, printAttempts: true }
      });
      const totalTxAttempts = siblingJobs.reduce((sum, j) => sum + (j.printAttempts || 0), 0);
      if (totalTxAttempts >= maxAttempts) {
        const err = new Error(
          `Maximum ${maxAttempts} print attempts exceeded for payment transaction ${existingJob.paymentId}. Total attempts: ${totalTxAttempts}, maximum: ${maxAttempts}.`
        );
        err.code = 'MAX_PRINT_ATTEMPTS_EXCEEDED';
        err.statusCode = 409;
        err.attempts = totalTxAttempts;
        err.maxAttempts = maxAttempts;
        throw err;
      }

      const payRes = await tx.payment.updateMany({
        where: {
          id: existingJob.paymentId,
          status: 'SUCCESS',
          authorizedPrintAttempts: { lt: maxAttempts },
          legacyAttemptsUnknown: false
        },
        data: {
          authorizedPrintAttempts: { increment: 1 }
        }
      });

      if (payRes.count === 0) {
        const freshPayment = await tx.payment.findUnique({
          where: { id: existingJob.paymentId },
          select: { authorizedPrintAttempts: true, legacyAttemptsUnknown: true }
        });
        if (freshPayment?.legacyAttemptsUnknown) {
          const err = new Error(`Payment transaction ${existingJob.paymentId} has unverified legacy attempt history.`);
          err.code = 'LEGACY_ATTEMPTS_EXHAUSTED';
          err.statusCode = 409;
          throw err;
        }
        const attempts = freshPayment?.authorizedPrintAttempts ?? maxAttempts;
        const err = new Error(
          `Maximum ${maxAttempts} print attempts exceeded for payment transaction ${existingJob.paymentId}. Total attempts: ${attempts}.`
        );
        err.code = 'MAX_PRINT_ATTEMPTS_EXCEEDED';
        err.statusCode = 409;
        err.attempts = attempts;
        err.maxAttempts = maxAttempts;
        throw err;
      }
    }

    const retryClaim = await tx.printJob.updateMany({
      where: {
        id: existingJob.id,
        status: 'FAILED',
        legacyAttemptsUnknown: false,
        printAttempts: { lt: maxAttempts }
      },
      data: { status: 'WAITING', reservedForRetry: true }
    });

    if (retryClaim.count === 0) {
      const err = new Error(
        `Job ${cleanShortId} could not be claimed for retry (concurrent modification or attempt ceiling reached).`
      );
      err.code = 'RETRY_CLAIM_FAILED';
      err.statusCode = 409;
      throw err;
    }

    if (tx.activityLog) {
      let validUserId = null;
      if (user?.id) {
        if (tx.user && typeof tx.user.findUnique === 'function') {
          const foundUser = await tx.user.findUnique({ where: { id: user.id } });
          if (foundUser) validUserId = user.id;
        } else {
          validUserId = user.id;
        }
      }
      await tx.activityLog.create({
        data: {
          action: 'PRINT_JOB_AUTHORIZED_RETRY',
          details: JSON.stringify({
            jobId: existingJob.id,
            shortId: cleanShortId,
            operatorId: user?.id || 'SUPERADMIN',
            operatorRole: user?.role || 'SUPERADMIN',
            operatorReason: sanitizedReason,
            currentAttempts,
            maxAttempts,
            previousStatus: 'FAILED',
            newStatus: 'WAITING'
          }),
          userId: validUserId,
          machineId: existingJob.machineId || null
        }
      });
    }

    if (tx.printHistory) {
      await tx.printHistory.create({
        data: {
          printJobId: existingJob.id,
          success: false,
          errorDetails: `Authorized operator retry: ${sanitizedReason}`,
          completedAt: new Date()
        }
      });
    }
  }, { maxWait: 5000, timeout: 10000 });
}

/**
 * Orchestrates SUPERADMIN /dispatch-job with UP-02 3-attempt cap, legacy
 * fail-closed checks, payment confirmation, retry reservation & rollback.
 */
async function dispatchOrRetryPrintJob({ body, user, io }) {
  const { shortId, reason } = body || {};
  if (!shortId || typeof shortId !== 'string' || !shortId.trim()) {
    return failResult(400, 'INVALID_SHORT_ID', 'shortId is required');
  }
  const cleanShortId = shortId.trim();

  if (cleanShortId === 'ab36197e') {
    return failResult(
      400,
      'PROTECTED_BASELINE_JOB',
      'Historical baseline job ab36197e is protected and cannot be retried or dispatched'
    );
  }

  const existingJob = await prisma.printJob.findUnique({
    where: { shortId: cleanShortId },
    include: { machine: true, payment: true }
  });
  if (!existingJob) {
    return failResult(404, 'JOB_NOT_FOUND', 'Job not found');
  }

  const maxAttempts = queueService.MAX_PRINT_ATTEMPTS || MAX_ATTEMPTS_FALLBACK;

  // UP-03: Ambiguity Lockout
  if (existingJob.status === 'PRINTING') {
    return failResult(
      409,
      'AMBIGUOUS_JOB_LOCKED',
      `Job ${cleanShortId} is currently in PRINTING (ambiguous physical outcome). Must be resolved by authorized operator before re-dispatch.`,
      { status: existingJob.status }
    );
  }

  // Reject terminal or unpaid jobs upfront (COMPLETED, CANCELLED, CANCELLED_AFTER_PARTIAL_PRINT, PENDING_PAYMENT)
  if (!['WAITING', 'FAILED'].includes(existingJob.status)) {
    return failResult(
      409,
      'INVALID_JOB_STATUS',
      `Job ${cleanShortId} cannot be dispatched or retried from status '${existingJob.status}'.`,
      { status: existingJob.status }
    );
  }

  // UP-02 fail-closed legacy checks
  if (existingJob.legacyAttemptsUnknown === true) {
    return failResult(
      409,
      'LEGACY_ATTEMPTS_EXHAUSTED',
      `Job ${cleanShortId} belongs to a legacy transaction with unverified attempts and cannot be dispatched.`
    );
  }
  if (existingJob.payment && existingJob.payment.legacyAttemptsUnknown === true) {
    return failResult(
      409,
      'LEGACY_ATTEMPTS_EXHAUSTED',
      `Job ${cleanShortId} parent payment has unverified legacy attempts and cannot be dispatched.`
    );
  }

  const currentAttempts = existingJob.printAttempts || 0;
  if (currentAttempts >= maxAttempts) {
    return failResult(
      409,
      'MAX_PRINT_ATTEMPTS_EXCEEDED',
      `Maximum ${maxAttempts} print attempts exceeded for job ${cleanShortId}. Current attempts: ${currentAttempts}, maximum: ${maxAttempts}.`,
      { attempts: currentAttempts, maxAttempts }
    );
  }

  if (existingJob.paymentId) {
    const siblingJobs = await prisma.printJob.findMany({
      where: { paymentId: existingJob.paymentId },
      select: { id: true, printAttempts: true }
    });
    const totalTxAttempts = siblingJobs.reduce((sum, j) => sum + (j.printAttempts || 0), 0);
    if (totalTxAttempts >= maxAttempts) {
      return failResult(
        409,
        'MAX_PRINT_ATTEMPTS_EXCEEDED',
        `Maximum ${maxAttempts} print attempts exceeded for payment transaction ${existingJob.paymentId}. Total attempts: ${totalTxAttempts}, maximum: ${maxAttempts}.`,
        { attempts: totalTxAttempts, maxAttempts }
      );
    }
    const hasPreReservedSlot = existingJob.status === 'WAITING' && Boolean(existingJob.reservedForRetry);
    const paymentAttempts = existingJob.payment?.authorizedPrintAttempts || 0;
    const isPaymentExhausted = hasPreReservedSlot
      ? paymentAttempts > maxAttempts
      : paymentAttempts >= maxAttempts;
    if (existingJob.payment && isPaymentExhausted) {
      return failResult(
        409,
        'MAX_PRINT_ATTEMPTS_EXCEEDED',
        `Maximum ${maxAttempts} print attempts exceeded for payment transaction ${existingJob.paymentId}.`,
        { attempts: existingJob.payment.authorizedPrintAttempts, maxAttempts }
      );
    }

    if (!existingJob.payment || existingJob.payment.status !== 'SUCCESS') {
      return failResult(
        400,
        'PAYMENT_NOT_CONFIRMED',
        `Cannot dispatch job ${cleanShortId}: Payment status is '${existingJob.payment?.status || 'UNKNOWN'}', expected 'SUCCESS'.`
      );
    }
  } else if (existingJob.cost > 0 && !existingJob.isTest) {
    return failResult(
      400,
      'PAYMENT_REQUIRED',
      `Cannot dispatch job ${cleanShortId}: Commercial print job requires a confirmed payment transaction.`
    );
  }

  let restoredFromFailed = false;
  if (existingJob.status === 'FAILED') {
    const reasonValidation = validateOperatorReason(reason);
    if (!reasonValidation.valid) {
      return failResult(400, 'INVALID_OPERATOR_REASON', reasonValidation.error);
    }

    try {
      await authorizeFailedJobRetry(
        existingJob,
        cleanShortId,
        reasonValidation.sanitized,
        currentAttempts,
        maxAttempts,
        user
      );
      restoredFromFailed = true;
      const targetIo = io || global.io;
      if (targetIo) {
        try {
          emitJobStatusChanged(targetIo, existingJob, {
            status: 'WAITING',
            reservedForRetry: true
          });
        } catch (emitError) {
          console.error(`Failed to emit post-commit WAITING retry event for job ${cleanShortId}:`, emitError.message);
        }
      }
    } catch (txErr) {
      const knownCodes = new Set([
        'RETRY_CLAIM_FAILED',
        'MAX_PRINT_ATTEMPTS_EXCEEDED',
        'PAYMENT_NOT_CONFIRMED',
        'PAYMENT_ALREADY_REFUNDED',
        'LEGACY_ATTEMPTS_EXHAUSTED'
      ]);
      if (knownCodes.has(txErr.code)) {
        return failResult(txErr.statusCode || 409, txErr.code, txErr.message, {
          attempts: txErr.attempts,
          maxAttempts: txErr.maxAttempts || maxAttempts
        });
      }
      console.error('Failed to commit retry authorization transaction:', txErr);
      return failResult(
        500,
        'RETRY_TRANSACTION_FAILED',
        `Failed to commit retry authorization and audit records: ${txErr.message}`
      );
    }
  }

  const usesReservedAttempt = Boolean(restoredFromFailed || existingJob.reservedForRetry);

  let dispatchResult;
  try {
    dispatchResult = await queueService.startPrintingProcess(cleanShortId, io, {
      isAuthorizedRetry: usesReservedAttempt
    });
  } catch (dispatchError) {
    if (restoredFromFailed) {
      await rollbackAuthorizedRetry(
        existingJob,
        cleanShortId,
        `Dispatch exception rollback to FAILED: ${dispatchError.message}`,
        io
      ).catch((err) => console.error(`Rollback error for authorized retry ${cleanShortId}:`, err));
    }
    throw dispatchError;
  }

  const dispatchFailed =
    !dispatchResult ||
    dispatchResult.success === false ||
    dispatchResult.outcome === 'NOT_DISPATCHED';

  if (dispatchFailed) {
    const failureCode = dispatchResult?.code || dispatchResult?.reason || 'DISPATCH_NOT_CONFIRMED';
    const failureMessage =
      dispatchResult?.message ||
      (failureCode === 'SOCKET_IO_UNAVAILABLE'
        ? 'Socket.IO server unavailable for dispatch.'
        : failureCode === 'DISPATCH_NOT_CONFIRMED'
          ? 'Dispatch did not return a confirmed result.'
          : 'Dispatch failed.');
    if (restoredFromFailed) {
      await rollbackAuthorizedRetry(
        existingJob,
        cleanShortId,
        `Dispatch refused rollback to FAILED [${failureCode}]: ${failureMessage}`,
        io
      ).catch((err) => console.error(`Rollback error for authorized retry ${cleanShortId}:`, err));
    }
    const statusCode =
      failureCode === 'MAX_PRINT_ATTEMPTS_EXCEEDED' ||
      failureCode === 'LEGACY_ATTEMPTS_EXHAUSTED'
        ? 409
        : 400;
    return failResult(statusCode, failureCode, failureMessage, {
      attempts: dispatchResult?.attempts ?? currentAttempts,
      maxAttempts: dispatchResult?.maxAttempts || maxAttempts
    });
  }

  const freshJob = await prisma.printJob.findUnique({
    where: { shortId: cleanShortId },
    select: { shortId: true, status: true, printAttempts: true }
  });

  const isQueuedAsync = Boolean(dispatchResult?.queued);
  const observedAttempts = freshJob?.printAttempts ?? currentAttempts;
  const finalAttempts =
    isQueuedAsync && freshJob?.status === 'WAITING'
      ? Math.min(maxAttempts, observedAttempts + 1)
      : observedAttempts;

  return {
    statusCode: 200,
    payload: {
      success: true,
      message: `Dispatched ${cleanShortId}`,
      queued: isQueuedAsync,
      job: freshJob,
      attempts: finalAttempts,
      maxAttempts
    }
  };
}

module.exports = {
  dispatchOrRetryPrintJob
};
