const { Queue, Worker } = require('bullmq');
const { connection } = require('./redisClient');
const prisma = require('../utils/prisma');
const { isValidJobTransition } = require('../utils/stateMachine');
const { isMultiPrinterDispatchEnabled } = require('../utils/multiPrinterDispatchPolicy');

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
    data: { status: terminalStatus }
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

  const statusEvent = { id: job.id, shortId: job.shortId, status: terminalStatus, error: reason, code };
  if (globalIo) {
    if (job.machineId) globalIo.to(`machine_${job.machineId}`).emit('job_status_changed', statusEvent);
    globalIo.to(`job_${job.shortId}`).emit('job_status_changed', statusEvent);
    if (job.machine?.companyId) {
      globalIo.to(`company_${job.machine.companyId}`).emit('job_status_changed', statusEvent);
    }
    globalIo.to('superadmins').emit('job_status_changed', statusEvent);
    globalIo.to('admins').emit('job_status_changed', statusEvent);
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

const processJob = async (shortId) => {
  try {
    const dbJob = await prisma.printJob.findUnique({
      where: { shortId },
      include: { document: true, printerDevice: true, payment: true }
    });
    if (!dbJob) return { outcome: 'NOT_FOUND', dispatched: false };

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
        return { outcome: 'BLOCKED', dispatched: false, code: blockedCode, reason: blockedReason };
      }
    }

    // Validate state transition using state machine
    if (!isValidJobTransition(dbJob.status, 'PRINTING')) {
      console.warn(`Job ${shortId}: cannot transition from ${dbJob.status} to PRINTING, skipping`);
      return {
        outcome: dbJob.status === 'PRINTING' ? 'ALREADY_IN_PROGRESS' : 'NOT_DISPATCHED',
        dispatched: false,
        currentStatus: dbJob.status
      };
    }

    // Preflight Socket.IO and machine binding before claiming WAITING -> PRINTING
    if (!globalIo) {
      console.warn(`Job ${shortId}: Socket.IO is unavailable before claim; leaving job in WAITING.`);
      return {
        outcome: 'NOT_DISPATCHED',
        dispatched: false,
        reason: 'SOCKET_IO_UNAVAILABLE'
      };
    }
    if (!dbJob.machineId) {
      console.warn(`Job ${shortId}: missing machineId before claim; refusing dispatch without claiming WAITING.`);
      return {
        outcome: 'INVALID_JOB',
        dispatched: false,
        reason: 'MISSING_MACHINE'
      };
    }

    // Atomic test-and-set: guarantee exactly-once transition from WAITING to PRINTING
    // Ensures concurrent dispatches, interruptions, and admin retries cannot duplicate physical prints
    const updateResult = await prisma.printJob.updateMany({
      where: {
        shortId,
        status: 'WAITING',
        printerDeviceId: dbJob.printerDeviceId || null
      },
      data: { status: 'PRINTING' }
    });

    if (updateResult.count === 0) {
      console.warn(`Job ${shortId}: cannot claim WAITING lock (job is already printing or processed), skipping physical print dispatch`);
      return { outcome: 'ALREADY_IN_PROGRESS', dispatched: false };
    }

    const updatedJob = await prisma.printJob.findUnique({
      where: { shortId },
      include: { document: true, printerDevice: true, payment: true }
    });

    if (!updatedJob) {
      console.error(`[POST_CLAIM_ERROR] Job ${shortId}: claimed successfully but record could not be re-fetched from database`);
      return { outcome: 'NOT_FOUND', dispatched: false };
    }

    // QG-01: Check document presence and filename
    if (!updatedJob.document || !updatedJob.document.filename) {
      console.error(`[POST_CLAIM_ERROR] Job ${shortId}: missing document or filename. Cannot print. Marking job FAILED.`);
      await prisma.printJob.update({
        where: { shortId },
        data: { status: 'FAILED' }
      });
      return { outcome: 'INVALID_JOB', dispatched: false, reason: 'MISSING_DOCUMENT' };
    }

    // QG-02: Check machine assignment
    if (!updatedJob.machineId) {
      console.error(`[POST_CLAIM_ERROR] Job ${shortId}: no machineId assigned. Cannot route to printer. Marking job FAILED.`);
      await prisma.printJob.update({
        where: { shortId },
        data: { status: 'FAILED' }
      });
      return { outcome: 'INVALID_JOB', dispatched: false, reason: 'MISSING_MACHINE' };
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
        return { outcome: 'BLOCKED', dispatched: false, code: 'PRINTER_DEVICE_CHANGED_BEFORE_DISPATCH' };
      }
    }

    let handoffSent = false;
    if (globalIo) {
        // Emit status change to machine room + admins only
        // Emit status change is now handled universally by Prisma $extends
        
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
          handoffSent = true;
        } else {
          // No machineId assigned — cannot send to a specific printer
          // Log a warning instead of broadcasting to ALL sockets
          console.warn(`Job ${updatedJob.shortId} has no machineId — cannot route to printer agent`);
        }
      }

      if (!handoffSent) {
        return {
          outcome: 'NOT_DISPATCHED',
          dispatched: false,
          reason: globalIo ? 'MISSING_MACHINE' : 'SOCKET_IO_UNAVAILABLE'
        };
      }

      console.log(`Job ${shortId} is now PRINTING. Waiting for agent feedback...`);
      // The physical printer agent will now respond with 'print_spooler_success' or 'print_spooler_error'
      // which will be handled in socket.js to mark the job as COMPLETED or FAILED.
      return { outcome: 'HANDOFF_SENT', dispatched: true };
  } catch(e) {
    console.error(`Error processing job ${shortId}:`, e);
    throw e;
  }
};

const initWorker = async (io) => {
  globalIo = io;
  if (!useRedis || !printQueue) return null;
  if (printWorker && workerReady) return printWorker;

  try {
    // Keep the backend event publisher single-threaded so Agent receipt order is
    // deterministic. Per-device lanes in the Agent serialize same-printer work
    // while allowing independent printers to download/submit in parallel.
    printWorker = new Worker('printQueue', async (job) => {
      const { shortId } = job.data;
      await processJob(shortId);
    }, { connection, concurrency: 1 });

    printWorker.on('failed', (job, err) => {
      console.error(`Physical Print Job ${job.id} failed without automatic retry: ${err.message}`);
    });

    await Promise.all([
      printQueue.waitUntilReady(),
      printWorker.waitUntilReady()
    ]);
    workerReady = true;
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

const QUEUE_OPERATION_TIMEOUT_MS = 2500;

const withQueueTimeout = async (promise, label = 'operation') => {
  let timeoutId;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timeoutId = setTimeout(
          () => reject(new Error(`Redis queue ${label} timed out after ${QUEUE_OPERATION_TIMEOUT_MS}ms`)),
          QUEUE_OPERATION_TIMEOUT_MS
        );
      })
    ]);
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
};

/**
 * Enqueues or verifies a test-print job in BullMQ without blindly assuming
 * Queue.add() created a new job. Fails closed if an existing deterministic
 * job is in `failed` or mismatched state, and verifies post-add presence.
 */
const enqueueTestPrintWithVerification = async (shortId, io) => {
  if (io) globalIo = io;
  const deterministicJobId = `print_${shortId}`;

  if (useRedis && printQueue) {
    const classifyVerifiedJob = async (queueJob, isExisting) => {
      if (!queueJob) {
        return {
          outcome: 'UNVERIFIED',
          dispatchState: 'UNKNOWN',
          retryable: true,
          queueJobId: deterministicJobId,
          reason: 'BullMQ add() resolved, but job was not present on verification lookup.'
        };
      }
      if (queueJob.data?.shortId !== shortId) {
        return {
          outcome: 'AMBIGUOUS',
          dispatchState: 'QUEUE_JOB_MISMATCH',
          retryable: false,
          queueJobId: deterministicJobId,
          reason: 'BullMQ job payload shortId does not match target test job.'
        };
      }

      const state = await withQueueTimeout(queueJob.getState(), 'state lookup');
      if (['waiting', 'delayed', 'active', 'waiting-children'].includes(state)) {
        return {
          outcome: isExisting ? 'ALREADY_QUEUED' : 'ENQUEUED',
          dispatchState: state === 'active' ? 'ACTIVE' : 'QUEUED',
          retryable: false,
          queueJobId: deterministicJobId,
          queueState: state
        };
      }
      if (state === 'completed') {
        return {
          outcome: 'QUEUE_WORKER_COMPLETED',
          dispatchState: 'WORKER_COMPLETED',
          retryable: false,
          queueJobId: deterministicJobId,
          queueState: state
        };
      }
      if (state === 'failed') {
        return {
          outcome: 'FAILED_IN_QUEUE',
          dispatchState: 'QUEUE_FAILED',
          retryable: false,
          queueJobId: deterministicJobId,
          queueState: state,
          failedReason: queueJob.failedReason || 'Previous BullMQ job failed.'
        };
      }

      return {
        outcome: 'AMBIGUOUS',
        dispatchState: 'UNKNOWN',
        retryable: true,
        queueJobId: deterministicJobId,
        queueState: state,
        reason: `Unexpected BullMQ job state: ${state}`
      };
    };

    try {
      const existingQueueJob = await withQueueTimeout(printQueue.getJob(deterministicJobId), 'lookup');
      if (existingQueueJob) {
        return await classifyVerifiedJob(existingQueueJob, true);
      }

      await withQueueTimeout(
        printQueue.add('printJob', { shortId }, {
          jobId: deterministicJobId,
          attempts: 1, // Preserve the no-automatic-reprint safety policy.
          removeOnComplete: true,
          removeOnFail: false
        }),
        'enqueue'
      );

      const verifiedJob = await withQueueTimeout(printQueue.getJob(deterministicJobId), 'post-enqueue lookup');
      return await classifyVerifiedJob(verifiedJob, false);
    } catch (error) {
      return {
        outcome: 'QUEUE_UNAVAILABLE',
        dispatchState: 'WAITING',
        retryable: true,
        queueJobId: deterministicJobId,
        error: error.message
      };
    }
  }

  if (isRedisRequired) {
    return {
      outcome: 'QUEUE_UNAVAILABLE',
      dispatchState: 'WAITING',
      retryable: true,
      queueJobId: deterministicJobId,
      error: 'Durable print queue is not ready; refusing an in-memory physical print dispatch.'
    };
  }

  try {
    const processResult = await processJob(shortId);
    if (processResult && processResult.outcome === 'HANDOFF_SENT') {
      return {
        outcome: 'DISPATCHED_IN_MEMORY',
        dispatchState: 'DISPATCHED_IN_MEMORY',
        retryable: false,
        queueJobId: deterministicJobId,
        queueState: 'in_memory'
      };
    }

    if (processResult && processResult.outcome === 'ALREADY_IN_PROGRESS') {
      return {
        outcome: 'ALREADY_IN_PROGRESS_IN_MEMORY',
        dispatchState: processResult.currentStatus || 'ALREADY_IN_PROGRESS',
        retryable: false,
        queueJobId: deterministicJobId,
        queueState: 'in_memory',
        reason: 'Job was already claimed or is in progress; no duplicate dispatch occurred.'
      };
    }

    return {
      outcome: 'AMBIGUOUS',
      dispatchState: processResult?.outcome || 'NOT_DISPATCHED',
      retryable: false,
      queueJobId: deterministicJobId,
      queueState: 'in_memory',
      reason: processResult?.reason || processResult?.code || 'In-memory processJob did not emit physical_print_job.'
    };
  } catch (error) {
    const postErrJob = await prisma.printJob.findUnique({
      where: { shortId },
      select: { status: true }
    }).catch(() => null);
    if (postErrJob && postErrJob.status === 'PRINTING') {
      return {
        outcome: 'AMBIGUOUS',
        dispatchState: 'AMBIGUOUS_IN_MEMORY',
        retryable: false,
        queueJobId: deterministicJobId,
        queueState: 'in_memory',
        reason: `In-memory dispatch threw after claiming PRINTING: ${error.message}`
      };
    }
    return {
      outcome: 'QUEUE_UNAVAILABLE',
      dispatchState: 'WAITING',
      retryable: true,
      queueJobId: deterministicJobId,
      error: error.message
    };
  }
};

const startPrintingProcess = async (shortId, io) => {
  if (io) globalIo = io;

  if (useRedis && printQueue) {
    let timeoutId;
    try {
      const enqueuePromise = printQueue.add('printJob', { shortId }, {
        jobId: `print_${shortId}`,
        attempts: 1, // Preserve the no-automatic-reprint safety policy.
        removeOnComplete: true,
        removeOnFail: false
      });

      await Promise.race([
        enqueuePromise,
        new Promise((_, reject) => {
          timeoutId = setTimeout(
            () => reject(new Error('Redis queue operation timed out after 2500ms')),
            2500
          );
        })
      ]);
    } catch (error) {
      if (isRedisRequired) {
        // Do not dispatch a physical print outside the durable queue in production.
        throw new Error(`Durable print queue unavailable for job ${shortId}; no in-memory dispatch was attempted: ${error.message}`);
      }
      console.warn(`Redis queue unavailable (${error.message}), using the development/test in-memory fallback.`);
      try {
        await processJob(shortId);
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
      await processJob(shortId);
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
  clearInterval(cleanupTimer);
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

// Cleanup abandoned jobs and flag stale PRINTING jobs for operator review every 15 minutes
const cleanupTimer = setInterval(async () => {
  try {
    const oneHourAgo = new Date(Date.now() - ABANDONED_JOB_TTL_MS);
    const { deleteFile } = require('../utils/storage');

    // 1. Delete genuinely abandoned unlinked PENDING_PAYMENT jobs safely
    await cleanupAbandonedJobs({ deleteFileFn: deleteFile });

    // Keep stale PRINTING jobs locked and send them for physical/operator review.
    const stuckReview = await flagStuckJobsForOperatorReview({ now: new Date(), staleMs: 15 * 60 * 1000 });
    if (stuckReview.createdCount > 0 || stuckReview.failedCount > 0) {
      console.warn('[PRINT_RECOVERY] Stale jobs require physical/operator review:', stuckReview);
    }
    // 3. Delete files for COMPLETED, FAILED, and REFUNDED jobs older than 1 hour
    await cleanupExpiredJobFiles({ deleteFileFn: deleteFile });
  } catch (error) {
    console.error('Error during cleanup:', error);
  }
}, 15 * 60 * 1000);

if (typeof cleanupTimer.unref === 'function') {
  cleanupTimer.unref();
}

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

  for (const job of oldFinishedJobs) {
    try {
      if (!job.document || !job.document.filename) {
        summary.skippedCount++;
        continue;
      }

      // Check if another active job is still referencing this document
      if (job.document.id) {
        const activeSiblingCount = await db.printJob.count({
          where: {
            documentId: job.document.id,
            id: { not: job.id },
            status: { in: ['PENDING_PAYMENT', 'PAID', 'PRINTING'] }
          }
        });

        if (activeSiblingCount > 0) {
          summary.skippedCount++;
          continue;
        }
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

const _setQueueForTesting = (mockQueue, isRedis, io) => {
  printQueue = mockQueue;
  if (typeof isRedis === 'boolean') {
    useRedis = isRedis;
  }
  if (io !== undefined) {
    globalIo = io;
  }
};

module.exports = {
  processJob,
  startPrintingProcess,
  enqueueTestPrintWithVerification,
  calculateEstimatedWaitTime,
  initWorker,
  cleanupAbandonedJobs,
  cleanupExpiredJobFiles,
  flagStuckJobsForOperatorReview,
  buildAbandonedJobWhere,
  hasProtectedJobReferences,
  _setQueueForTesting,
  getQueueHealth,
  closeQueueService
};
