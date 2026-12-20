const { Queue, Worker } = require('bullmq');
const crypto = require('crypto');
const { connection } = require('./redisClient');
const prisma = require('../utils/prisma');
const { isValidJobTransition } = require('../utils/stateMachine');
const { isMultiPrinterDispatchEnabled } = require('../utils/multiPrinterDispatchPolicy');
const { emitJobStatusChanged } = require('../utils/jobSocketEvents');

const isCashAtCounterPayment = (job) =>
  String(job?.payment?.paymentMethod || '').toLowerCase() === 'cash' ||
  String(job?.payment?.gatewayOrderId || '').toLowerCase().startsWith('cash_order_') ||
  job?.paymentMode === 'CASH_AT_COUNTER';

/**
 * A queue item must never disappear while leaving a paid device-bound job in
 * WAITING. If authorization fails before Agent dispatch, terminally fail the
 * job, record the reason and notify watchers. Gateway refunds are only used
 * for successful non-cash payments; physical cash requires manual settlement.
 */
const failBlockedDeviceDispatch = async (job, expectedStatus, code, reason) => {
  if (!job?.shortId || !job?.printerDeviceId || !['WAITING', 'PRINTING'].includes(expectedStatus)) {
    return false;
  }

  const terminalStatus = expectedStatus === 'WAITING' ? 'CANCELLED' : 'FAILED';
  if (!isValidJobTransition(expectedStatus, terminalStatus)) {
    console.error(`Job ${job.shortId}: state machine rejected dispatch-block transition from ${expectedStatus} to ${terminalStatus}.`);
    return false;
  }

  const updateResult = await prisma.printJob.updateMany({
    where: {
      shortId: job.shortId,
      status: expectedStatus,
      printerDeviceId: job.printerDeviceId
    },
    data: {
      status: terminalStatus,
      ...(expectedStatus === 'WAITING' ? { reservedForRetry: false } : {})
    }
  });
  if (updateResult.count !== 1) {
    console.warn(`Job ${job.shortId}: dispatch failure was not applied because its state/binding changed concurrently.`);
    return false;
  }

  const errorDetails = `Device dispatch refused [${code}]: ${reason}`;
  try {
    await prisma.printHistory.create({
      data: {
        printJobId: job.id,
        success: false,
        errorDetails,
        completedAt: new Date()
      }
    });
  } catch (historyError) {
    console.error(`Job ${job.shortId}: could not write dispatch refusal history:`, historyError.message);
  }

  if (globalIo) {
    emitJobStatusChanged(globalIo, job, {
      status: terminalStatus,
      error: reason,
      code
    });
  }

  if (job.paymentId && job.payment?.status === 'SUCCESS') {
    if (isCashAtCounterPayment(job)) {
      try {
        const existingCashReview = await prisma.reconciliationRecord.findFirst({
          where: {
            paymentId: job.paymentId,
            printJobId: job.id,
            discrepancyType: 'CASH_REFUND_REQUIRES_MANUAL_SETTLEMENT',
            resolved: false
          }
        });
        if (!existingCashReview) {
          await prisma.reconciliationRecord.create({
            data: {
              paymentId: job.paymentId,
              printJobId: job.id,
              status: 'MANUAL_REVIEW_REQUIRED',
              discrepancyType: 'CASH_REFUND_REQUIRES_MANUAL_SETTLEMENT',
              details: JSON.stringify({
                code,
                reason,
                amount: job.payment.amount,
                paymentMethod: job.payment.paymentMethod,
                paymentMode: job.paymentMode || null,
                jobShortId: job.shortId,
                message: 'Cash was collected at the counter. Verify whether the customer has received a physical cash return; do not issue a Cashfree refund.'
              })
            }
          });
        }
      } catch (reviewError) {
        console.error(`Job ${job.shortId}: could not record manual cash settlement review:`, reviewError.message);
      }
    } else {
      const validJobCost = Number(job.cost);
      if (!Number.isFinite(validJobCost) || validJobCost <= 0) {
        throw new Error(`Invalid job cost (${job.cost}) for job ${job.shortId}; cannot issue automated refund`);
      }

      const idempotencyKey = `device_dispatch_blocked_${job.id}_${job.paymentId}`;
      try {
        const paymentsService = require('../modules/payments/payments.service');
        await paymentsService.refundPayment(
          job.shortId,
          null,
          `Automatic refund: physical printer dispatch was blocked (${code}). ${reason}`,
          {
            initiatedBy: 'SYSTEM',
            preserveJobStatus: true,
            amount: validJobCost,
            idempotencyKey
          }
        );
      } catch (refundError) {
        console.error(`Job ${job.shortId}: automatic refund failed after dispatch refusal:`, refundError.message);
        try {
          const existingFailed = await prisma.refund.findFirst({
            where: {
              OR: [
                { idempotencyKey },
                { paymentId: job.paymentId, printJobId: job.id }
              ]
            }
          });
          const isTimeout = refundError.code === 'ECONNABORTED' || Boolean(refundError.message?.includes('timeout'));
          let failedRefundId = existingFailed?.id;
          if (!existingFailed) {
            const refundRecord = await prisma.refund.create({
              data: {
                idempotencyKey,
                paymentId: job.paymentId,
                printJobId: job.id,
                gatewayRefundId: `ref_blocked_${job.shortId}_${Date.now()}`,
                amount: validJobCost,
                currency: job.payment?.currency || 'INR',
                reason: `Automatic refund failed after physical printer dispatch blocked (${code}): ${reason}`,
                status: isTimeout ? 'PROCESSING' : 'FAILED',
                failureReason: refundError.message,
                retryEligible: !isTimeout,
                initiatedBy: 'SYSTEM'
              }
            });
            failedRefundId = refundRecord.id;
          }
          await prisma.reconciliationRecord.create({
            data: {
              paymentId: job.paymentId,
              refundId: failedRefundId || null,
              printJobId: job.id,
              status: 'PENDING_RECONCILIATION',
              discrepancyType: isTimeout ? 'AMBIGUOUS_GATEWAY_OUTCOME' : 'FAILED_AUTOMATIC_REFUND',
              details: JSON.stringify({ code, reason, error: refundError.message, jobShortId: job.shortId }),
              resolved: false,
              dispatchState: isTimeout ? 'OUTCOME_UNKNOWN' : 'NOT_DISPATCHED'
            }
          }).catch(() => {});
        } catch (recordError) {
          console.error(`Failed to record persistent refund failure for job ${job.shortId}:`, recordError.message);
        }
      }
    }
  }

  console.warn(`Job ${job.shortId} was marked ${terminalStatus} because device dispatch was refused [${code}].`);
  return true;
};

const isProductionRuntime = process.env.NODE_ENV === 'production';
const isRedisRequired = isProductionRuntime || process.env.QUEUE_REDIS_REQUIRED === 'true';

let printQueue = null;
let printWorker = null;
let workerReady = false;
let useRedis = Boolean(connection);

if (!useRedis) {
  if (isRedisRequired) {
    throw new Error('PrintGo production queue requires Redis; refusing to initialize an in-memory print queue.');
  }
  console.warn('BullMQ is not configured; using the development/test in-memory fallback.');
} else {
  try {
    printQueue = new Queue('printQueue', { connection });
  } catch (error) {
    if (isRedisRequired) {
      throw new Error(`Failed to initialize the durable print queue: ${error.message}`);
    }
    console.warn('BullMQ initialization failed, using the development/test in-memory fallback:', error.message);
    useRedis = false;
  }
}

let globalIo = null;
const MAINTENANCE_SWEEP_INTERVAL_MS = 15 * 60 * 1000;
let cleanupTimer = null;
let maintenanceSweepInFlight = false;
let strandedReconcileInFlight = false;

/** Only an auditable SUPERADMIN diagnostic job may cross the isTest worker boundary. */
const isAuthorizedAdminDiagnosticTestJob = async (job, dbClient = prisma) => {
  if (!job || job.isTest !== true || !job.id || !job.machineId || !job.printerDeviceId || !job.printerWindowsQueueName) return false;
  let snapshot;
  try { snapshot = JSON.parse(job.pricingSnapshot || 'null'); } catch { return false; }
  if (!snapshot || snapshot.diagnosticType !== 'ADMIN_PRINTER_DEVICE_TEST_PRINT' || snapshot.nonCommercial !== true ||
      snapshot.machineId !== job.machineId || snapshot.printerDeviceId !== job.printerDeviceId ||
      snapshot.windowsPrinterName !== job.printerWindowsQueueName || typeof snapshot.idempotencyKey !== 'string' || !snapshot.idempotencyKey.trim() ||
      job.cost !== 0 || job.customerId !== null || job.paymentId !== null || job.paymentMode !== null ||
      job.color !== 'bw' || job.duplex !== 'single' || job.copies !== 1 || job.pagesToPrint !== 1 || job.paperSize !== 'A4') return false;
  const activityLogRepo = dbClient?.activityLog && typeof dbClient.activityLog.findMany === 'function'
    ? dbClient.activityLog
    : prisma.activityLog;
  if (typeof activityLogRepo?.findMany !== 'function') return false;
  const needle = JSON.stringify({ shortId: job.shortId }).slice(1, -1);
  const records = await activityLogRepo.findMany({ where: { action: 'ADMIN_TEST_PRINT_CREATED', machineId: job.machineId,
    details: { contains: needle } }, include: { user: { select: { role: true } } },
    orderBy: { createdAt: 'desc' }, take: 5 });
  return records.some((record) => {
    if (!record || !record.details) return false;
    try {
      const details = JSON.parse(record.details);
      return Boolean(record.userId && record.user?.role === 'SUPERADMIN' && details.shortId === job.shortId && details.printJobId === job.id &&
        details.printerDeviceId === job.printerDeviceId && details.windowsPrinterName === job.printerWindowsQueueName &&
        details.idempotencyKey === snapshot.idempotencyKey && typeof details.reason === 'string' && details.reason.trim().length >= 10);
    } catch { return false; }
  });
};

const MAX_PRINT_ATTEMPTS = 3;

const processJob = async (shortId, options = {}) => {
  try {
    const dbJob = await prisma.printJob.findUnique({
      where: { shortId },
      include: {
        document: true,
        printerDevice: true,
        payment: true,
        machine: { select: { id: true, name: true, companyId: true } }
      }
    });
    if (!dbJob) return { success: false, code: 'JOB_NOT_FOUND', message: `Job ${shortId} not found` };

    // Test jobs may exercise payment/order flows, but must never enter the
    // physical print pipeline. Enforce this at the worker boundary so webhook,
    // polling, admin retry, recovery and direct queue callers all fail closed.
    // Test jobs are blocked unless their exact diagnostic metadata and durable SUPERADMIN audit marker match.
    if (dbJob.isTest === true && !(await isAuthorizedAdminDiagnosticTestJob(dbJob))) {
      console.warn('Test job ' + shortId + ': no valid Admin diagnostic authorization; physical print dispatch refused.');
      return { success: false, code: 'UNAUTHORIZED_TEST_JOB', message: `Test job ${shortId} lacks Admin diagnostic authorization.` };
    }

    // The database reservation is strictly authoritative; stale BullMQ job data
    // can never bypass or suppress payment attempt accounting.
    const isAuthorizedRetry = Boolean(dbJob.reservedForRetry);

    // UP-02: Fast fail-closed check for legacy unverified attempts
    if (dbJob.legacyAttemptsUnknown || (dbJob.payment && dbJob.payment.legacyAttemptsUnknown)) {
      console.warn(`Job ${shortId}: Legacy transaction has unverified historical attempts. Re-dispatch is disallowed under UP-02.`);
      return {
        success: false,
        code: 'LEGACY_ATTEMPTS_EXHAUSTED',
        message: `Job ${shortId} belongs to a legacy transaction with unverified historical attempts. Re-dispatch is disallowed under fail-closed policy UP-02.`,
        attempts: MAX_PRINT_ATTEMPTS,
        maxAttempts: MAX_PRINT_ATTEMPTS
      };
    }

    // UP-02 Canonical Policy: Maximum 3 total authorized print attempts per transaction (including original)
    const currentAttempts = dbJob.printAttempts || 0;
    if (currentAttempts >= MAX_PRINT_ATTEMPTS) {
      console.warn(`Job ${shortId}: Maximum print attempts reached (${currentAttempts}/${MAX_PRINT_ATTEMPTS}). Disallowing physical print dispatch.`);
      return {
        success: false,
        code: 'MAX_PRINT_ATTEMPTS_EXCEEDED',
        message: `Maximum ${MAX_PRINT_ATTEMPTS} print attempts exceeded for job ${shortId}. Current attempts: ${currentAttempts}.`,
        attempts: currentAttempts,
        maxAttempts: MAX_PRINT_ATTEMPTS
      };
    }

    // Fast check on payment level if payment is already exhausted
    if (dbJob.payment) {
      const isExhausted = isAuthorizedRetry
        ? (dbJob.payment.authorizedPrintAttempts || 0) > MAX_PRINT_ATTEMPTS
        : (dbJob.payment.authorizedPrintAttempts || 0) >= MAX_PRINT_ATTEMPTS;

      if (isExhausted) {
        console.warn(`Payment ${dbJob.paymentId}: Transaction print attempts cap reached (${dbJob.payment.authorizedPrintAttempts}/${MAX_PRINT_ATTEMPTS}). Disallowing dispatch for job ${shortId}.`);
        return {
          success: false,
          code: 'MAX_PRINT_ATTEMPTS_EXCEEDED',
          message: `Maximum ${MAX_PRINT_ATTEMPTS} print attempts exceeded for payment transaction ${dbJob.paymentId}. Total attempts: ${dbJob.payment.authorizedPrintAttempts}.`,
          attempts: dbJob.payment.authorizedPrintAttempts,
          maxAttempts: MAX_PRINT_ATTEMPTS
        };
      }
    }

    // Paid commercial jobs require a linked SUCCESS payment. Explicitly free or
    // test jobs may dispatch without a Payment row; any existing linked payment
    // must still be SUCCESS.
    const paymentRequired = (!Number.isFinite(Number(dbJob.cost)) || Number(dbJob.cost) > 0) && dbJob.isTest !== true;
    if ((paymentRequired && (!dbJob.paymentId || !dbJob.payment || dbJob.payment.status !== 'SUCCESS')) ||
        (dbJob.paymentId && (!dbJob.payment || dbJob.payment.status !== 'SUCCESS'))) {
      return {
        success: false,
        code: 'PAYMENT_NOT_CONFIRMED',
        message: `Job ${shortId} has no eligible confirmed payment; physical dispatch is blocked.`
      };
    }

    // Device-bound jobs are dispatched only after the explicit feature gate and
    // a fresh DB check of Machine ownership, approval evidence and exact queue.
    // Legacy Machine-QR jobs (printerDeviceId=null) retain the original route.
    if (dbJob.printerDeviceId) {
      const device = dbJob.printerDevice;
      let blockedCode = null;
      let blockedReason = null;
      if (!isMultiPrinterDispatchEnabled(dbJob.machineId)) {
        blockedCode = 'DISPATCH_FEATURE_DISABLED';
        blockedReason = 'Multi-printer dispatch is disabled. Please contact shop staff for assistance.';
      } else if (
        !device ||
        device.id !== dbJob.printerDeviceId ||
        device.machineId !== dbJob.machineId ||
        device.status !== 'ACTIVE' ||
        !device.approvedAt ||
        typeof device.windowsPrinterName !== 'string' ||
        !device.windowsPrinterName.trim()
      ) {
        blockedCode = 'PRINTER_DEVICE_UNAVAILABLE';
        blockedReason = 'The selected physical printer is no longer approved, active or correctly mapped. Please contact shop staff.';
      } else if (
        typeof dbJob.printerWindowsQueueName !== 'string' ||
        !dbJob.printerWindowsQueueName.trim() ||
        dbJob.printerWindowsQueueName !== device.windowsPrinterName
      ) {
        blockedCode = 'PRINTER_QUEUE_SNAPSHOT_MISMATCH';
        blockedReason = 'The printer queue mapping changed after this job was created. This job was not submitted to a different queue; please create a new print job.';
      }

      if (blockedCode) {
        await failBlockedDeviceDispatch(dbJob, 'WAITING', blockedCode, blockedReason);
        return { success: false, code: blockedCode, message: blockedReason };
      }
    }

    // A missing Socket.IO publisher must be detected before the atomic claim.
    // Otherwise the job can be stranded in PRINTING without ever reaching an Agent.
    if (!globalIo || typeof globalIo.to !== 'function') {
      return { outcome: 'NOT_DISPATCHED', dispatched: false, reason: 'SOCKET_IO_UNAVAILABLE' };
    }

    // Validate state transition using state machine
    if (!isValidJobTransition(dbJob.status, 'PRINTING')) {
      console.warn(`Job ${shortId}: cannot transition from ${dbJob.status} to PRINTING, skipping`);
      return {
        success: false,
        code: 'INVALID_TRANSITION',
        message: `Job ${shortId}: cannot transition from ${dbJob.status} to PRINTING.`
      };
    }

    // Authoritative Database Transaction-level Atomic Reservation:
    // Guarantees serialization across sibling jobs sharing the same paymentId,
    // mutual exclusion with refunds, and atomic claim from WAITING to PRINTING.
    const executeReservation = async (client) => {
      if (dbJob.paymentId) {
        if (typeof client.$executeRawUnsafe !== 'function') {
          const err = new Error('Payment/refund concurrency lock could not be acquired; dispatch is blocked.');
          err.code = 'PAYMENT_NOT_CONFIRMED';
          throw err;
        }
        await client.$executeRawUnsafe(
          `SELECT pg_advisory_xact_lock(hashtext('payment_refund_${dbJob.paymentId}'))`
        );

        if (!client.refund || typeof client.refund.findFirst !== 'function') {
          const err = new Error('Refund eligibility could not be verified; dispatch is blocked.');
          err.code = 'PAYMENT_NOT_CONFIRMED';
          throw err;
        }
        const activeRefund = await client.refund.findFirst({
          where: {
            paymentId: dbJob.paymentId,
            status: { in: ['SUCCESS', 'PROCESSING', 'PENDING'] }
          }
        });
        if (activeRefund) {
          const err = new Error(`Payment ${dbJob.paymentId} has an active or completed refund; dispatch is blocked.`);
          err.code = 'PAYMENT_NOT_CONFIRMED';
          throw err;
        }

        if (!isAuthorizedRetry) {
          const payRes = await client.payment.updateMany({
            where: {
              id: dbJob.paymentId,
              status: 'SUCCESS',
              authorizedPrintAttempts: { lt: MAX_PRINT_ATTEMPTS },
              legacyAttemptsUnknown: false
            },
            data: {
              authorizedPrintAttempts: { increment: 1 }
            }
          });

          if (payRes.count === 0) {
            const currentPayment = await client.payment.findUnique({
              where: { id: dbJob.paymentId },
              select: { status: true, authorizedPrintAttempts: true, legacyAttemptsUnknown: true }
            });
            if (!currentPayment || currentPayment.status !== 'SUCCESS') {
              const err = new Error(`Payment ${dbJob.paymentId} is not confirmed SUCCESS.`);
              err.code = 'PAYMENT_NOT_CONFIRMED';
              throw err;
            }
            if (currentPayment.legacyAttemptsUnknown) {
              const err = new Error(`Payment transaction ${dbJob.paymentId} has unverified legacy attempt history.`);
              err.code = 'LEGACY_ATTEMPTS_EXHAUSTED';
              throw err;
            }
            const reservedAttempts = currentPayment.authorizedPrintAttempts ?? MAX_PRINT_ATTEMPTS;
            const err = new Error(`Maximum ${MAX_PRINT_ATTEMPTS} print attempts exceeded for payment transaction ${dbJob.paymentId}. Total attempts: ${reservedAttempts}.`);
            err.code = 'MAX_PRINT_ATTEMPTS_EXCEEDED';
            err.attempts = reservedAttempts;
            err.maxAttempts = MAX_PRINT_ATTEMPTS;
            throw err;
          }
        } else {
          const currentPayment = await client.payment.findUnique({
            where: { id: dbJob.paymentId },
            select: { status: true, authorizedPrintAttempts: true, legacyAttemptsUnknown: true }
          });
          if (!currentPayment || currentPayment.status !== 'SUCCESS') {
            const err = new Error(`Payment ${dbJob.paymentId} is not confirmed SUCCESS.`);
            err.code = 'PAYMENT_NOT_CONFIRMED';
            throw err;
          }
          if (currentPayment.legacyAttemptsUnknown) {
            const err = new Error(`Payment transaction ${dbJob.paymentId} has unverified legacy attempt history.`);
            err.code = 'LEGACY_ATTEMPTS_EXHAUSTED';
            throw err;
          }
          if ((currentPayment.authorizedPrintAttempts ?? 0) > MAX_PRINT_ATTEMPTS) {
            const err = new Error(`Maximum ${MAX_PRINT_ATTEMPTS} print attempts exceeded for payment transaction ${dbJob.paymentId}. Total attempts: ${currentPayment.authorizedPrintAttempts}.`);
            err.code = 'MAX_PRINT_ATTEMPTS_EXCEEDED';
            err.attempts = currentPayment.authorizedPrintAttempts;
            err.maxAttempts = MAX_PRINT_ATTEMPTS;
            throw err;
          }
        }
      }

      // Atomically claim PrintJob WAITING -> PRINTING, increment printAttempts, and clear reservedForRetry
      const jobRes = await client.printJob.updateMany({
        where: {
          shortId,
          status: 'WAITING',
          printerDeviceId: dbJob.printerDeviceId || null,
          printAttempts: { lt: MAX_PRINT_ATTEMPTS },
          legacyAttemptsUnknown: false
        },
        data: {
          status: 'PRINTING',
          printAttempts: { increment: 1 },
          reservedForRetry: false
        }
      });

      if (jobRes.count === 0) {
        const err = new Error(`Cannot claim WAITING lock or maximum attempts reached for job ${shortId}.`);
        err.code = 'DISPATCH_CLAIM_FAILED';
        throw err;
      }

      const updated = await client.printJob.findUnique({
        where: { shortId },
        include: {
          document: true,
          printerDevice: true,
          payment: true,
          machine: { select: { id: true, name: true, companyId: true } }
        }
      });

      return updated;
    };

    let updatedJob = null;
    try {
      if (typeof prisma.$transaction === 'function') {
        updatedJob = await prisma.$transaction(async (tx) => {
          return await executeReservation(tx);
        }, { maxWait: 5000, timeout: 10000 });
      } else {
        updatedJob = await executeReservation(prisma);
      }
    } catch (resErr) {
      if (resErr.code === 'MAX_PRINT_ATTEMPTS_EXCEEDED') {
        console.warn(`Job ${shortId}: Transaction print attempts cap reached. Disallowing dispatch.`);
        return {
          success: false,
          code: 'MAX_PRINT_ATTEMPTS_EXCEEDED',
          message: resErr.message,
          attempts: resErr.attempts || MAX_PRINT_ATTEMPTS,
          maxAttempts: MAX_PRINT_ATTEMPTS
        };
      }
      if (resErr.code === 'PAYMENT_NOT_CONFIRMED') {
        console.warn(`Job ${shortId}: ${resErr.message}`);
        return { success: false, code: 'PAYMENT_NOT_CONFIRMED', message: resErr.message };
      }
      if (resErr.code === 'LEGACY_ATTEMPTS_EXHAUSTED') {
        console.warn(`Job ${shortId}: ${resErr.message}`);
        return {
          success: false,
          code: 'LEGACY_ATTEMPTS_EXHAUSTED',
          message: resErr.message,
          attempts: MAX_PRINT_ATTEMPTS,
          maxAttempts: MAX_PRINT_ATTEMPTS
        };
      }
      if (resErr.code === 'DISPATCH_CLAIM_FAILED') {
        console.warn(`Job ${shortId}: cannot claim WAITING lock or attempt limit reached, skipping physical print dispatch`);
        return {
          success: false,
          code: 'DISPATCH_CLAIM_FAILED',
          message: resErr.message
        };
      }
      throw resErr;
    }

    if (!updatedJob) {
      console.error(`[POST_CLAIM_ERROR] Job ${shortId}: claimed successfully but record could not be re-fetched from database`);
      return { success: false, code: 'POST_CLAIM_ERROR', message: `Job ${shortId} could not be reloaded after reservation.` };
    }

    if (globalIo) {
      try {
        emitJobStatusChanged(globalIo, updatedJob, {
          status: 'PRINTING',
          reservedForRetry: false
        });
      } catch (emitError) {
        console.error(`Failed to emit post-commit PRINTING job_status_changed for job ${shortId}:`, emitError.message);
      }
    }

    // Record persistent attempt audit trail in ActivityLog
    if (prisma.activityLog && typeof prisma.activityLog.create === 'function') {
      await Promise.resolve(prisma.activityLog.create({
        data: {
          action: 'PRINT_ATTEMPT_DISPATCHED',
          details: JSON.stringify({
            jobId: updatedJob.id,
            shortId: updatedJob.shortId,
            attempt: updatedJob.printAttempts,
            maxAttempts: MAX_PRINT_ATTEMPTS,
            machineId: updatedJob.machineId,
            printerDeviceId: updatedJob.printerDeviceId || null,
            timestamp: new Date().toISOString()
          }),
          machineId: updatedJob.machineId || null
        }
      })).catch((logErr) => console.error('Failed to log attempt in ActivityLog:', logErr.message));
    }

    // QG-01: Check document presence and filename
    if (!updatedJob.document || !updatedJob.document.filename) {
      console.error(`[POST_CLAIM_ERROR] Job ${shortId}: missing document or filename. Cannot print. Marking job FAILED.`);
      await prisma.printJob.update({
        where: { shortId },
        data: { status: 'FAILED' }
      });
      return {
        success: false,
        code: 'MISSING_DOCUMENT',
        message: 'The print job has no document filename and cannot be dispatched.',
        attempts: updatedJob.printAttempts || 0,
        maxAttempts: MAX_PRINT_ATTEMPTS
      };
    }

    // QG-02: Check machine assignment
    if (!updatedJob.machineId) {
      console.error(`[POST_CLAIM_ERROR] Job ${shortId}: no machineId assigned. Cannot route to printer. Marking job FAILED.`);
      await prisma.printJob.update({
        where: { shortId },
        data: { status: 'FAILED' }
      });
      return {
        success: false,
        code: 'MISSING_MACHINE_ID',
        message: 'The print job has no assigned machine and cannot be dispatched.',
        attempts: updatedJob.printAttempts || 0,
        maxAttempts: MAX_PRINT_ATTEMPTS
      };
    }

    // Re-check immediately before sending the Agent event. A concurrent Admin
    // disable/remap after the initial read must fail closed, never fall back.
    if (updatedJob?.printerDeviceId) {
      const device = updatedJob.printerDevice;
      const deviceStillValid = Boolean(
        isMultiPrinterDispatchEnabled(updatedJob.machineId) &&
        device &&
        device.id === updatedJob.printerDeviceId &&
        device.machineId === updatedJob.machineId &&
        device.status === 'ACTIVE' &&
        device.approvedAt &&
        typeof device.windowsPrinterName === 'string' &&
        device.windowsPrinterName.trim() &&
        typeof updatedJob.printerWindowsQueueName === 'string' &&
        updatedJob.printerWindowsQueueName.trim() &&
        updatedJob.printerWindowsQueueName === device.windowsPrinterName
      );
      if (!deviceStillValid) {
        await failBlockedDeviceDispatch(
          updatedJob,
          'PRINTING',
          'PRINTER_DEVICE_CHANGED_BEFORE_DISPATCH',
          'The selected physical printer changed or became unavailable before Agent dispatch. Please contact shop staff.'
        );
        return {
          success: false,
          code: 'PRINTER_DEVICE_CHANGED_BEFORE_DISPATCH',
          message: 'The selected physical printer changed or became unavailable before Agent dispatch. Please contact shop staff.'
        };
      }
    }

    if (globalIo) {
        const printData = {
          jobId: updatedJob.shortId,
          fileUrl: (updatedJob.document && updatedJob.document.filename) ? updatedJob.document.filename.replace(/^https:\/\/localhost:5000/, 'http://localhost:5000') : '', 
          originalName: updatedJob.document ? updatedJob.document.originalName : '',
          pagesToPrint: updatedJob.pagesToPrint,
          settings: {
            color: updatedJob.color,
            duplex: updatedJob.duplex,
            copies: updatedJob.copies,
            pageRangeType: updatedJob.pageRangeType,
            customRange: updatedJob.customRange
          },
          price: updatedJob.cost,
          encryptedKey: updatedJob.encryptedKey,
          iv: updatedJob.iv,
          ...(updatedJob.printerDeviceId ? {
            printerDeviceId: updatedJob.printerDeviceId,
            windowsPrinterName: updatedJob.printerWindowsQueueName
          } : {})
        };
        
        if (updatedJob.machineId) {
          globalIo.to(`machine_${updatedJob.machineId}`).emit('physical_print_job', printData);
        } else {
          // No machineId assigned — cannot send to a specific printer
          // Log a warning instead of broadcasting to ALL sockets
          console.warn(`Job ${updatedJob.shortId} has no machineId — cannot route to printer agent`);
        }
      }
      
      console.log(`Job ${shortId} is now PRINTING. Waiting for agent feedback...`);
      // The physical printer agent will now respond with 'print_spooler_success' or 'print_spooler_error'
      // which will be handled in socket.js to mark the job as COMPLETED or FAILED.
      return {
        success: true,
        shortId,
        attempts: updatedJob.printAttempts || 1,
        maxAttempts: MAX_PRINT_ATTEMPTS
      };
  } catch(e) {
    console.error(`Error processing job ${shortId}:`, e);
    throw e;
  }
};

const initWorker = async (io) => {
  globalIo = io;
  ensureMaintenanceTimer();
  if (!useRedis || !printQueue) return null;
  if (printWorker && workerReady) return printWorker;

  try {
    // Keep the backend event publisher single-threaded so Agent receipt order is
    // deterministic. Per-device lanes in the Agent serialize same-printer work
    // while allowing independent printers to download/submit in parallel.
    printWorker = new Worker('printQueue', async (job) => {
      const { shortId, isAuthorizedRetry } = job.data;
      await processJob(shortId, { isAuthorizedRetry });
    }, { connection, concurrency: 1 });

    printWorker.on('failed', (job, err) => {
      console.error(`Physical Print Job ${job.id} failed without automatic retry: ${err.message}`);
    });

    await Promise.all([
      printQueue.waitUntilReady(),
      printWorker.waitUntilReady()
    ]);
    workerReady = true;
    reconcileStrandedWaitingJobs({ io }).catch(err => {
      console.error('[STRANDED_JOB_RECONCILER] Initial worker startup sweep failed:', err.message);
    });
    return printWorker;
  } catch (error) {
    workerReady = false;
    if (printWorker) {
      await printWorker.close().catch(() => {});
      printWorker = null;
    }
    if (isRedisRequired) {
      throw new Error(`Durable print worker failed to become ready: ${error.message}`);
    }
    useRedis = false;
    console.warn('BullMQ worker failed to start; using the development/test in-memory fallback:', error.message);
    return null;
  }
};

/**
 * Durably enqueue and verify a single Admin diagnostic print. Redis-only:
 * never fall back to direct in-memory dispatch without a verified outcome.
 */
const enqueueTestPrintWithVerification = async (shortId, io) => {
  if (io) globalIo = io;
  const deterministicJobId = 'print_' + shortId;
  if (!useRedis || !printQueue) return { outcome: 'QUEUE_UNAVAILABLE', dispatchState: 'WAITING', retryable: true, queueJobId: deterministicJobId, error: 'Durable print queue is not ready; diagnostic dispatch refused.' };
  const withTimeout = (promise, label) => {
    let timeoutId;
    return Promise.race([promise, new Promise((_, reject) => { timeoutId = setTimeout(() => reject(new Error('Redis queue ' + label + ' timed out after 2500ms')), 2500); })]).finally(() => { if (timeoutId) clearTimeout(timeoutId); });
  };
  const classify = async (queueJob, isExisting) => {
    if (!queueJob) return { outcome: 'UNVERIFIED', dispatchState: 'UNKNOWN', retryable: true, queueJobId: deterministicJobId, reason: 'Queue item was not found during verification.' };
    if (queueJob.data?.shortId !== shortId) return { outcome: 'AMBIGUOUS', dispatchState: 'QUEUE_JOB_MISMATCH', retryable: false, queueJobId: deterministicJobId, reason: 'Queue payload does not match the diagnostic job.' };
    const state = await withTimeout(queueJob.getState(), 'state lookup');
    if (['waiting', 'delayed', 'active', 'waiting-children'].includes(state)) return { outcome: isExisting ? 'ALREADY_QUEUED' : 'ENQUEUED', dispatchState: state === 'active' ? 'ACTIVE' : 'QUEUED', retryable: false, queueJobId: deterministicJobId, queueState: state };
    if (state === 'completed') return { outcome: 'QUEUE_WORKER_COMPLETED', dispatchState: 'WORKER_COMPLETED', retryable: false, queueJobId: deterministicJobId, queueState: state };
    if (state === 'failed') return { outcome: 'FAILED_IN_QUEUE', dispatchState: 'QUEUE_FAILED', retryable: false, queueJobId: deterministicJobId, queueState: state, failedReason: queueJob.failedReason || 'Previous queue job failed.' };
    return { outcome: 'AMBIGUOUS', dispatchState: 'UNKNOWN', retryable: true, queueJobId: deterministicJobId, queueState: state, reason: 'Unexpected BullMQ state: ' + state };
  };
  try {
    const existing = await withTimeout(printQueue.getJob(deterministicJobId), 'lookup');
    if (existing) return await classify(existing, true);
    await withTimeout(printQueue.add('printJob', { shortId }, { jobId: deterministicJobId, attempts: 1, removeOnComplete: true, removeOnFail: false }), 'enqueue');
    const verified = await withTimeout(printQueue.getJob(deterministicJobId), 'post-enqueue lookup');
    return await classify(verified, false);
  } catch (error) {
    return { outcome: 'QUEUE_UNAVAILABLE', dispatchState: 'WAITING', retryable: true, queueJobId: deterministicJobId, error: error.message };
  }
};
const startPrintingProcess = async (shortId, io, options = {}) => {
  if (io) globalIo = io;

  if (useRedis && printQueue) {
    let timeoutId;
    try {
      const queueJobId = `print_${shortId}`;
      const enqueuePromise = (async () => {
        const readyStates = ['waiting', 'active', 'delayed', 'paused', 'prioritized', 'waiting-children'];
        const ensureJobQueued = async (job, alreadyExisted) => {
          if (!job) throw new Error(`BullMQ did not return a job for ${queueJobId}.`);
          const state = await job.getState();

          if (state === 'failed') {
            try {
              if (typeof job.updateData === 'function') {
                await job.updateData({
                  shortId,
                  isAuthorizedRetry: Boolean(options.isAuthorizedRetry)
                });
              }
              await job.retry('failed', { resetAttemptsMade: true });
              return { job, requeued: true };
            } catch (retryError) {
              const stateAfterRace = await job.getState();
              if (readyStates.includes(stateAfterRace)) {
                return { job, alreadyQueued: true };
              }
              throw retryError;
            }
          }

          if (readyStates.includes(state)) {
            return { job, alreadyQueued: Boolean(alreadyExisted) };
          }

          if (state === 'completed') {
            return {
              failure: {
                success: false,
                code: 'QUEUE_JOB_ALREADY_COMPLETED',
                message: `Queue job ${queueJobId} is already completed; refusing to enqueue a duplicate physical print.`
              }
            };
          }

          throw new Error(`Queue job ${queueJobId} is in unsupported state "${state}"; refusing duplicate dispatch.`);
        };

        const existingJob = await printQueue.getJob(queueJobId);
        if (existingJob) return ensureJobQueued(existingJob, true);

        const addedJob = await printQueue.add('printJob', {
          shortId,
          isAuthorizedRetry: Boolean(options.isAuthorizedRetry)
        }, {
          jobId: queueJobId,
          attempts: 1, // Preserve the no-automatic-reprint safety policy.
          removeOnComplete: true,
          removeOnFail: false
        });

        return ensureJobQueued(addedJob, false);
      })();

      const queueResult = await Promise.race([
        enqueuePromise,
        new Promise((_, reject) => {
          timeoutId = setTimeout(
            () => reject(new Error('Redis queue operation timed out after 2500ms')),
            2500
          );
        })
      ]);
      if (queueResult.failure) return queueResult.failure;
      return {
        success: true,
        queued: true,
        jobId: queueResult.job?.id || queueJobId,
        requeued: Boolean(queueResult.requeued),
        alreadyQueued: Boolean(queueResult.alreadyQueued)
      };
    } catch (error) {
      if (isRedisRequired) {
        // Do not dispatch a physical print outside the durable queue in production.
        throw new Error(`Durable print queue unavailable for job ${shortId}; no in-memory dispatch was attempted: ${error.message}`);
      }
      console.warn(`Redis queue unavailable (${error.message}), using the development/test in-memory fallback.`);
      try {
        return await processJob(shortId, options);
      } catch (processingError) {
        // Preserve the existing non-production fallback contract. BullMQ Worker
        // executions still receive the rethrow from processJob above.
        console.error(`Development/test in-memory fallback failed for job ${shortId}:`, processingError);
      }
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
    }
  } else if (isRedisRequired) {
    throw new Error('Durable print queue is not ready; refusing an in-memory physical print dispatch.');
  } else {
    try {
      return await processJob(shortId, options);
    } catch (processingError) {
      // Keep development/test callers non-throwing on local direct dispatch.
      // The durable BullMQ Worker path still records thrown processor errors.
      console.error(`Development/test in-memory fallback failed for job ${shortId}:`, processingError);
    }
  }
};

const getQueueHealth = () => {
  const workerRunning = Boolean(
    printWorker &&
    typeof printWorker.isRunning === 'function' &&
    printWorker.isRunning()
  );
  return {
    configured: Boolean(connection && printQueue),
    redisReady: Boolean(connection && connection.status === 'ready'),
    workerReady: workerReady && workerRunning,
    ready: Boolean(useRedis && connection && connection.status === 'ready' && printQueue && workerReady && workerRunning)
  };
};

const closeQueueService = async () => {
  if (cleanupTimer) {
    clearInterval(cleanupTimer);
    cleanupTimer = null;
  }
  workerReady = false;
  const worker = printWorker;
  const queue = printQueue;
  printWorker = null;
  printQueue = null;
  if (worker) await worker.close();
  if (queue) await queue.close();
};

const calculateEstimatedWaitTime = async (shortId) => {
  try {
    const queueJobs = await prisma.printJob.findMany({
      where: {
        status: { in: ['WAITING', 'PRINTING'] }
      },
      orderBy: { createdAt: 'asc' }
    });

    let waitTimeSeconds = 0;
    let jobsAhead = 0;

    for (const j of queueJobs) {
      if (j.shortId === shortId) break; 
      const pagesToPrint = j.pagesToPrint || 1;
      const copies = j.copies || 1;
      waitTimeSeconds += (pagesToPrint * copies * 2);
      jobsAhead++;
    }
    
    if (jobsAhead > 0) {
      waitTimeSeconds += (jobsAhead * 2); 
    }

    return Math.max(waitTimeSeconds, 3);
  } catch (error) {
    console.error('Error calculating ETA:', error);
    return 3;
  }
};

const ABANDONED_JOB_TTL_MS = 60 * 60 * 1000;

/**
 * Prisma filter matching only genuinely abandoned, unlinked PENDING_PAYMENT jobs.
 * Applied identically during candidate selection and atomic in-transaction deletion.
 */
const buildAbandonedJobWhere = (oneHourAgo) => ({
  status: 'PENDING_PAYMENT',
  createdAt: { lt: oneHourAgo },
  paymentId: null,
  payment: { is: null },
  invoice: { is: null },
  printHistory: { none: {} },
  isTest: false
});

/**
 * Checks both relational FKs and non-FK scalar references (printJobId / gatewayOrderId)
 * before permitting physical deletion of a PrintJob record.
 */
const hasProtectedJobReferences = async (db, job) => {
  const orderPrefixes = [
    { gatewayOrderId: { startsWith: `order_${job.shortId}_` } },
    { gatewayOrderId: { startsWith: `demo_order_${job.shortId}_` } }
  ];

  const [
    invoiceCount,
    historyCount,
    refundCount,
    creditNoteCount,
    reconciliationCount,
    paymentCount,
    paymentEventCount
  ] = await Promise.all([
    db.invoice.count({ where: { printJobId: job.id } }),
    db.printHistory.count({ where: { printJobId: job.id } }),
    db.refund.count({ where: { printJobId: job.id } }),
    db.creditNote.count({ where: { printJobId: job.id } }),
    db.reconciliationRecord.count({ where: { printJobId: job.id } }),
    db.payment.count({ where: { OR: orderPrefixes } }),
    db.paymentEvent.count({ where: { OR: orderPrefixes } })
  ]);

  return (
    invoiceCount > 0 ||
    historyCount > 0 ||
    refundCount > 0 ||
    creditNoteCount > 0 ||
    reconciliationCount > 0 ||
    paymentCount > 0 ||
    paymentEventCount > 0
  );
};

/**
 * Safely deletes abandoned PENDING_PAYMENT jobs one isolated transaction at a time.
 * Document files are removed strictly AFTER database transaction commit.
 */
const cleanupAbandonedJobs = async (options = {}) => {
  const db = options.prismaClient || prisma;
  const nowMs = options.now instanceof Date ? options.now.getTime() : Date.now();
  const ttlMs = typeof options.ttlMs === 'number' ? options.ttlMs : ABANDONED_JOB_TTL_MS;
  const oneHourAgo = new Date(nowMs - ttlMs);
  const deleteFileFn = options.deleteFileFn || require('../utils/storage').deleteFile;

  const baseWhere = buildAbandonedJobWhere(oneHourAgo);
  const candidateWhere = Array.isArray(options.jobIds)
    ? { AND: [baseWhere, { id: { in: options.jobIds } }] }
    : baseWhere;

  const candidates = await db.printJob.findMany({
    where: candidateWhere,
    include: { document: true },
    orderBy: { createdAt: 'asc' }
  });

  const summary = {
    scannedCount: candidates.length,
    deletedCount: 0,
    deletedJobIds: [],
    skippedCount: 0,
    filesDeleted: 0,
    orphanedFiles: [],
    errors: []
  };

  for (const candidate of candidates) {
    let txOutcome = { deleted: false, filenameToDelete: null };

    try {
      txOutcome = await db.$transaction(async (tx) => {
        const freshJob = await tx.printJob.findUnique({
          where: { id: candidate.id },
          include: { document: true, invoice: true, payment: true }
        });

        if (
          !freshJob ||
          freshJob.status !== 'PENDING_PAYMENT' ||
          !(freshJob.createdAt < oneHourAgo) ||
          freshJob.paymentId !== null ||
          freshJob.payment !== null ||
          freshJob.invoice !== null ||
          freshJob.isTest !== false
        ) {
          return { deleted: false, filenameToDelete: null };
        }

        if (await hasProtectedJobReferences(tx, freshJob)) {
          return { deleted: false, filenameToDelete: null };
        }

        const deleteRes = await tx.printJob.deleteMany({
          where: {
            id: freshJob.id,
            ...baseWhere
          }
        });

        if (deleteRes.count !== 1) {
          return { deleted: false, filenameToDelete: null };
        }

        const remainingDocumentRefs = freshJob.documentId
          ? await tx.printJob.count({ where: { documentId: freshJob.documentId } })
          : 0;

        return {
          deleted: true,
          filenameToDelete: remainingDocumentRefs === 0 ? (freshJob.document?.filename || null) : null
        };
      });
    } catch (jobErr) {
      summary.errors.push({ jobId: candidate.id, shortId: candidate.shortId, error: jobErr.message });
      console.error(`Cleanup skipped for job ${candidate.shortId} (${candidate.id}) due to DB error: ${jobErr.message}`);
      continue;
    }

    if (!txOutcome.deleted) {
      summary.skippedCount++;
      continue;
    }

    summary.deletedCount++;
    summary.deletedJobIds.push(candidate.id);

    if (txOutcome.filenameToDelete) {
      try {
        const fileDeleted = await deleteFileFn(txOutcome.filenameToDelete);
        if (fileDeleted === false) {
          throw new Error('Storage deleteFile returned false');
        }
        summary.filesDeleted++;
      } catch (fileErr) {
        summary.orphanedFiles.push({
          jobId: candidate.id,
          shortId: candidate.shortId,
          filename: txOutcome.filenameToDelete,
          error: fileErr.message
        });
        console.error(
          `[ORPHANED_FILE_CLEANUP] Deleted PrintJob ${candidate.shortId} (${candidate.id}), ` +
          `but failed to delete file '${txOutcome.filenameToDelete}': ${fileErr.message}`
        );
      }
    }
  }

  if (summary.deletedCount > 0) {
    console.log(`[CLEANUP] Removed ${summary.deletedCount} abandoned PENDING_PAYMENT job(s) from database.`);
  }

  return summary;
};

/**
/**
 * Stale PRINTING jobs have an uncertain physical outcome. Time elapsed is not
 * proof that nothing printed. Preserve PRINTING (and its dispatch lockout) and
 * create one durable operator-review record instead of auto-failing/refunding.
 */
const flagStuckJobsForOperatorReview = async (options = {}) => {
  const db = options.prismaClient || prisma;
  const now = options.now instanceof Date ? options.now : new Date();
  const staleMs = Number.isFinite(options.staleMs) ? options.staleMs : 15 * 60 * 1000;
  const cutoff = new Date(now.getTime() - staleMs);
  const discrepancyType = 'STUCK_PRINT_JOB_REQUIRES_OPERATOR_REVIEW';

  const jobs = (await db.printJob.findMany({
    where: {
      status: 'PRINTING',
      updatedAt: { lt: cutoff }
    },
    include: { payment: true }
  })) || [];

  const summary = {
    scannedCount: jobs.length,
    createdCount: 0,
    alreadyOpenCount: 0,
    failedCount: 0,
    errors: []
  };

  for (const job of jobs) {
    try {
      const existing = await db.reconciliationRecord.findFirst({
        where: {
          printJobId: job.id,
          discrepancyType,
          resolved: false
        }
      });
      if (existing) {
        summary.alreadyOpenCount++;
        continue;
      }

      await db.reconciliationRecord.create({
        data: {
          paymentId: job.paymentId || null,
          printJobId: job.id,
          status: 'MANUAL_REVIEW_REQUIRED',
          discrepancyType,
          details: JSON.stringify({
            jobShortId: job.shortId,
            priorStatus: 'PRINTING',
            paymentMethod: job.payment?.paymentMethod || null,
            paymentMode: job.paymentMode || null,
            gatewayOrderId: job.payment?.gatewayOrderId || null,
            message: 'Job exceeded the stale-print threshold. Physical outcome remains uncertain. Do not auto-transition to FAILED or initiate a refund; inspect the printer output and resolve through the authorized operator workflow.'
          })
        }
      });
      summary.createdCount++;
    } catch (error) {
      summary.failedCount++;
      summary.errors.push({ jobId: job.id, shortId: job.shortId, error: error.message });
      console.error('Could not flag stale print job ' + job.shortId + ' for operator review:', error.message);
    }
  }

  return summary;
};

// Periodic maintenance every 15 minutes: cleanup abandoned/expired files, flag stuck PRINTING jobs,
// and reconcile stranded WAITING jobs with non-overlapping execution.
const runMaintenanceSweep = async (options = {}) => {
  if (maintenanceSweepInFlight) {
    console.warn('[MAINTENANCE_SWEEP] Skipping overlapping periodic maintenance sweep.');
    return { skipped: true, reason: 'MAINTENANCE_SWEEP_IN_PROGRESS' };
  }

  maintenanceSweepInFlight = true;
  const results = {
    skipped: false,
    abandoned: null,
    stuckReview: null,
    expiredFiles: null,
    reconciledWaiting: null,
    errors: []
  };

  try {
    const deleteFileFn = options.deleteFileFn || require('../utils/storage').deleteFile;

    // 1. Delete genuinely abandoned unlinked PENDING_PAYMENT jobs safely
    try {
      results.abandoned = await cleanupAbandonedJobs({ deleteFileFn });
    } catch (error) {
      results.errors.push({ step: 'cleanupAbandonedJobs', error: error.message });
      console.error('[MAINTENANCE_SWEEP] cleanupAbandonedJobs failed:', error.message);
    }

    // 2. Keep stale PRINTING jobs locked and send them for physical/operator review.
    try {
      results.stuckReview = await flagStuckJobsForOperatorReview({ now: new Date(), staleMs: 15 * 60 * 1000 });
      if (results.stuckReview.createdCount > 0 || results.stuckReview.failedCount > 0) {
        console.warn('[PRINT_RECOVERY] Stale jobs require physical/operator review:', results.stuckReview);
      }
    } catch (error) {
      results.errors.push({ step: 'flagStuckJobsForOperatorReview', error: error.message });
      console.error('[MAINTENANCE_SWEEP] flagStuckJobsForOperatorReview failed:', error.message);
    }

    // 3. Delete files for COMPLETED, FAILED, and REFUNDED jobs older than 1 hour
    try {
      results.expiredFiles = await cleanupExpiredJobFiles({ deleteFileFn });
    } catch (error) {
      results.errors.push({ step: 'cleanupExpiredJobFiles', error: error.message });
      console.error('[MAINTENANCE_SWEEP] cleanupExpiredJobFiles failed:', error.message);
    }

    // 4. Reconcile any stranded WAITING jobs safely regardless of Redis worker startup timing.
    try {
      const sweepIo = options.io !== undefined ? options.io : globalIo;
      results.reconciledWaiting = await reconcileStrandedWaitingJobs({ io: sweepIo });
    } catch (error) {
      results.errors.push({ step: 'reconcileStrandedWaitingJobs', error: error.message });
      console.error('[STRANDED_JOB_RECONCILER] Periodic stranded WAITING sweep failed:', error.message);
    }

    return results;
  } finally {
    maintenanceSweepInFlight = false;
  }
};

const ensureMaintenanceTimer = () => {
  if (cleanupTimer) return cleanupTimer;
  cleanupTimer = setInterval(() => {
    runMaintenanceSweep().catch((error) => {
      console.error('Error during periodic maintenance sweep:', error);
    });
  }, MAINTENANCE_SWEEP_INTERVAL_MS);

  if (typeof cleanupTimer.unref === 'function') {
    cleanupTimer.unref();
  }
  return cleanupTimer;
};

ensureMaintenanceTimer();

const PROTECTED_SIBLING_JOB_STATUSES = ['PENDING_PAYMENT', 'WAITING', 'PRINTING'];

/**
 * Safely deletes files for COMPLETED, FAILED, and REFUNDED jobs older than the retention period.
 * Excludes documents already cleaned (filename === '') and isolates errors per record.
 */
const cleanupExpiredJobFiles = async (options = {}) => {
  const db = options.prismaClient || prisma;
  const nowMs = options.now instanceof Date ? options.now.getTime() : Date.now();
  const retentionMs = typeof options.retentionMs === 'number' ? options.retentionMs : 3600000; // 1 hour default
  const cutoffDate = new Date(nowMs - retentionMs);
  const deleteFileFn = options.deleteFileFn || require('../utils/storage').deleteFile;

  const oldFinishedJobs = (await db.printJob.findMany({
    where: {
      status: { in: ['COMPLETED', 'FAILED', 'REFUNDED'] },
      updatedAt: { lt: cutoffDate },
      document: {
        filename: { not: '' }
      }
    },
    include: { document: true }
  })) || [];

  const summary = {
    scannedCount: oldFinishedJobs.length,
    cleanedCount: 0,
    skippedCount: 0,
    failedCount: 0,
    errors: []
  };
  const cleanedDocumentIds = new Set();

  for (const job of oldFinishedJobs) {
    try {
      if (!job || !job.document || !job.document.filename) {
        summary.skippedCount++;
        continue;
      }

      if (!job.id || !job.document.id) {
        summary.failedCount++;
        summary.errors.push({
          jobId: job.id || null,
          shortId: job.shortId || null,
          error: 'Missing job or document identifier for sibling reference check'
        });
        console.error(`Skipping file deletion for job ${job.shortId || 'unknown'}: missing job or document ID.`);
        continue;
      }

      if (cleanedDocumentIds.has(job.document.id)) {
        summary.skippedCount++;
        continue;
      }

      // Check if another active or pending sibling job still references this document
      const activeSiblingCount = await db.printJob.count({
        where: {
          documentId: job.document.id,
          id: { not: job.id },
          status: { in: PROTECTED_SIBLING_JOB_STATUSES }
        }
      });

      if (!Number.isInteger(activeSiblingCount) || activeSiblingCount < 0) {
        summary.failedCount++;
        summary.errors.push({
          jobId: job.id,
          shortId: job.shortId,
          error: 'Uncertain active sibling job reference count; skipping deletion'
        });
        console.error(`Uncertain active sibling reference count for job ${job.shortId}. Skipping file deletion.`);
        continue;
      }

      if (activeSiblingCount > 0) {
        summary.skippedCount++;
        continue;
      }

      const fileDeleted = await deleteFileFn(job.document.filename);
      if (fileDeleted === false) {
        summary.failedCount++;
        summary.errors.push({
          jobId: job.id,
          shortId: job.shortId,
          error: 'Storage deleteFile returned false'
        });
        console.error(`Failed to delete storage file for job ${job.shortId}. Skipping DB update.`);
        continue;
      }

      // Clear filename in DB with empty string (satisfies non-nullable String schema)
      await db.document.update({
        where: { id: job.document.id },
        data: {
          filename: '',
          originalName: 'File deleted (retention period ended)'
        }
      });

      cleanedDocumentIds.add(job.document.id);
      summary.cleanedCount++;
      console.log(`🧹 Deleted stale file for job ${job.shortId}.`);
    } catch (jobErr) {
      summary.failedCount++;
      summary.errors.push({
        jobId: job.id,
        shortId: job.shortId,
        error: jobErr.message
      });
      console.error(`Error deleting stale file for job ${job.shortId}:`, jobErr.message);
    }
  }

  return summary;
};

const reconcileStrandedWaitingJobs = async (options = {}) => {
  if (strandedReconcileInFlight) {
    return {
      scannedCount: 0,
      dispatchedCount: 0,
      queuedCount: 0,
      skippedCount: 0,
      deferredDispatchCount: 0,
      failedCount: 0,
      skippedConcurrentRun: true,
      errors: []
    };
  }

  strandedReconcileInFlight = true;
  try {
    const db = options.prismaClient || prisma;
    const io = options.io !== undefined ? options.io : globalIo;
    const nowMs = options.now instanceof Date ? options.now.getTime() : Date.now();
    const thresholdMs = typeof options.thresholdMs === 'number' ? options.thresholdMs : 30000;
    const cutoffDate = new Date(nowMs - thresholdMs);

    const strandedJobs = (await db.printJob.findMany({
      where: {
        status: 'WAITING',
        updatedAt: { lt: cutoffDate },
        legacyAttemptsUnknown: false,
        printAttempts: { lt: MAX_PRINT_ATTEMPTS }
      },
      include: {
        payment: true,
        printerDevice: true,
        machine: true
      }
    })) || [];

    const summary = {
      scannedCount: strandedJobs.length,
      dispatchedCount: 0,
      queuedCount: 0,
      skippedCount: 0,
      deferredDispatchCount: 0,
      failedCount: 0,
      errors: []
    };

    for (const job of strandedJobs) {
      if (!job || job.status !== 'WAITING' || job.legacyAttemptsUnknown === true || (job.printAttempts || 0) >= MAX_PRINT_ATTEMPTS) {
        summary.skippedCount++;
        continue;
      }

      const paymentRequired = (!Number.isFinite(Number(job.cost)) || Number(job.cost) > 0) && job.isTest !== true;
      if ((paymentRequired && (!job.paymentId || !job.payment || job.payment.status !== 'SUCCESS')) ||
          (job.paymentId && (!job.payment || job.payment.status !== 'SUCCESS'))) {
        summary.skippedCount++;
        continue;
      }

      if (job.paymentId && db.refund && typeof db.refund.findFirst === 'function') {
        try {
          const activeRefund = await db.refund.findFirst({
            where: {
              paymentId: job.paymentId,
              status: { in: ['SUCCESS', 'PROCESSING', 'PENDING'] }
            }
          });
          if (activeRefund) {
            summary.skippedCount++;
            continue;
          }
        } catch (refErr) {
          summary.failedCount++;
          summary.errors.push({ shortId: job.shortId, error: refErr.message });
          continue;
        }
      }

      if (db.reconciliationRecord && typeof db.reconciliationRecord.findFirst === 'function') {
        try {
          const openReview = await db.reconciliationRecord.findFirst({
            where: {
              printJobId: job.id,
              resolved: false
            }
          });
          if (openReview) {
            summary.skippedCount++;
            continue;
          }
        } catch (reviewErr) {
          summary.failedCount++;
          summary.errors.push({ shortId: job.shortId, error: reviewErr.message });
          continue;
        }
      }

      const alreadyReserved = Boolean(job.reservedForRetry);
      const payAttempts = job.payment?.authorizedPrintAttempts || 0;
      const isPaymentExhausted = alreadyReserved
        ? payAttempts > MAX_PRINT_ATTEMPTS
        : payAttempts >= MAX_PRINT_ATTEMPTS;

      if (job.payment && (isPaymentExhausted || job.payment.legacyAttemptsUnknown)) {
        summary.skippedCount++;
        continue;
      }

      if (isRedisRequired && (!useRedis || !printQueue)) {
        summary.deferredDispatchCount++;
        console.warn(`[STRANDED_JOB_RECONCILER] Stranded WAITING job ${job.shortId} is eligible, deferring dispatch until durable Redis queue is ready.`);
        continue;
      }

      try {
        console.log(`[STRANDED_JOB_RECONCILER] Resuming stranded WAITING job ${job.shortId}...`);
        const dispatchResult = await startPrintingProcess(job.shortId, io, { isAuthorizedRetry: alreadyReserved });
        if (dispatchResult?.success === true && dispatchResult?.queued === true) {
          summary.queuedCount++;
        } else if (dispatchResult?.success === true) {
          summary.dispatchedCount++;
        } else {
          const dispatchCode = dispatchResult?.code || 'DISPATCH_NOT_CONFIRMED';
          const dispatchMessage = dispatchResult?.message || 'Dispatch did not return a confirmed success result.';
          summary.failedCount++;
          summary.errors.push({ shortId: job.shortId, code: dispatchCode, error: dispatchMessage });
          console.warn(`[STRANDED_JOB_RECONCILER] Dispatch was not confirmed for ${job.shortId} [${dispatchCode}]: ${dispatchMessage}`);
        }
      } catch (dispatchErr) {
        summary.failedCount++;
        summary.errors.push({ shortId: job.shortId, error: dispatchErr.message });
        console.error(`[STRANDED_JOB_RECONCILER] Error dispatching stranded job ${job.shortId}:`, dispatchErr.message);
      }
    }

    return summary;
  } finally {
    strandedReconcileInFlight = false;
  }
};

const _setQueueForTesting = (mockQueue, isRedis, io) => {
  printQueue = mockQueue;
  if (typeof isRedis === 'boolean') {
    useRedis = isRedis;
  }
  if (io !== undefined) {
    globalIo = io;
  }
};

const _getMaintenanceTimerStateForTesting = () => ({
  timerActive: Boolean(cleanupTimer),
  maintenanceSweepInFlight,
  strandedReconcileInFlight,
  intervalMs: MAINTENANCE_SWEEP_INTERVAL_MS
});

module.exports = {
  MAX_PRINT_ATTEMPTS,
  processJob,
  isAuthorizedAdminDiagnosticTestJob,
  startPrintingProcess,
  enqueueTestPrintWithVerification,
  calculateEstimatedWaitTime,
  initWorker,
  cleanupAbandonedJobs,
  cleanupExpiredJobFiles,
  flagStuckJobsForOperatorReview,
  reconcileStrandedWaitingJobs,
  runMaintenanceSweep,
  buildAbandonedJobWhere,
  hasProtectedJobReferences,
  _setQueueForTesting,
  _getMaintenanceTimerStateForTesting,
  getQueueHealth,
  closeQueueService
};
