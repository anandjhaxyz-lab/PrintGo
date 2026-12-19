const crypto = require('crypto');
const { PDFDocument, StandardFonts, rgb } = require('pdf-lib');
const defaultPrisma = require('../utils/prisma');
const AppError = require('../utils/AppError');
const { isMultiPrinterDispatchEnabled } = require('../utils/multiPrinterDispatchPolicy');
const { saveGeneratedPdfBuffer, deleteFile } = require('../utils/storage');
const {
  lockMachineAndDevice,
  assertNoActiveDispatchLease
} = require('./printerDeviceAdmin.service');

const IDEMPOTENCY_ACTION = 'ADMIN_TEST_PRINT_CREATED';

function generateShortId() {
  return crypto.randomBytes(4).toString('hex');
}

/**
 * Generates a minimal, low-ink, single-page A4 diagnostic PDF using pdf-lib.
 */
async function buildDiagnosticPdfBuffer({ machineId, printerDeviceId, windowsPrinterName, shortId, timestampIso }) {
  const pdfDoc = await PDFDocument.create();
  const page = pdfDoc.addPage([595.28, 841.89]); // A4 portrait
  const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
  const fontRegular = await pdfDoc.embedFont(StandardFonts.Helvetica);

  const ink = rgb(0.1, 0.1, 0.1);
  let y = 760;

  page.drawText('PrintGo Hardware Diagnostic Test Page', {
    x: 56,
    y,
    size: 16,
    font: fontBold,
    color: ink
  });

  y -= 28;
  const lines = [
    `Test Job Short ID : ${shortId}`,
    `Machine ID        : ${machineId}`,
    `PrinterDevice ID  : ${printerDeviceId}`,
    `Windows Queue     : ${windowsPrinterName}`,
    `Settings          : 1 page | 1 copy | B&W | Simplex | A4`,
    `Mode              : isTest=true (Non-Commercial Diagnostic)`,
    `Timestamp (UTC)   : ${timestampIso}`
  ];

  for (const line of lines) {
    page.drawText(line, {
      x: 56,
      y,
      size: 11,
      font: fontRegular,
      color: ink
    });
    y -= 20;
  }

  const bytes = await pdfDoc.save();
  return Buffer.from(bytes);
}

/**
 * Finds an existing test print job created under the same idempotencyKey + printerDeviceId.
 */
async function findIdempotentTestPrint(tx, machineId, printerDeviceId, idempotencyKey) {
  const candidates = await tx.activityLog.findMany({
    where: {
      action: IDEMPOTENCY_ACTION,
      machineId,
      details: { contains: `"idempotencyKey":"${idempotencyKey}"` }
    },
    orderBy: { createdAt: 'desc' },
    take: 5
  });

  for (const entry of candidates) {
    if (!entry.details) continue;
    let parsed;
    try {
      parsed = JSON.parse(entry.details);
    } catch {
      continue;
    }
    if (
      parsed &&
      parsed.idempotencyKey === idempotencyKey &&
      parsed.printerDeviceId === printerDeviceId &&
      typeof parsed.shortId === 'string' &&
      parsed.shortId
    ) {
      const existingJob = await tx.printJob.findUnique({
        where: { shortId: parsed.shortId },
        include: {
          document: true,
          printerDevice: true,
          machine: { select: { id: true, name: true, location: true } }
        }
      });
      if (existingJob) {
        return existingJob;
      }
    }
  }

  return null;
}

/**
 * Creates a single auditable, non-commercial test PrintJob (isTest=true) bound
 * strictly to an approved, active PrinterDevice and dispatches it via queueService.
 */
async function createAuditableTestPrintJob({
  printerDeviceId,
  reason,
  idempotencyKey,
  user,
  ipAddress = null,
  baseUrl = '',
  io = null,
  prisma = defaultPrisma,
  storage = { saveGeneratedPdfBuffer, deleteFile },
  queue = require('./queueService')
}) {
  if (!user || user.role !== 'SUPERADMIN' || !user.id) {
    throw new AppError('Only an authorized SUPERADMIN can trigger a test print.', 403);
  }

  const normalizedReason = typeof reason === 'string' ? reason.trim() : '';
  const normalizedKey = typeof idempotencyKey === 'string' ? idempotencyKey.trim() : '';

  let storedFile = null;
  let txResult;

  try {
    txResult = await prisma.$transaction(async (tx) => {
      const reference = await tx.printerDevice.findUnique({
        where: { id: printerDeviceId },
        select: { id: true, machineId: true }
      });
      if (!reference) {
        throw new AppError('Printer device not found.', 404);
      }

      // Reuse exact Machine -> PrinterDevice row locking order to serialize concurrent requests.
      await lockMachineAndDevice(tx, reference.machineId, printerDeviceId);

      const device = await tx.printerDevice.findUnique({
        where: { id: printerDeviceId },
        include: {
          machine: { select: { id: true, name: true, location: true, companyId: true } }
        }
      });
      if (!device || !device.machine) {
        throw new AppError('Printer device or machine not found.', 404);
      }

      // Check durable idempotency record under the device lock.
      const existingJob = await findIdempotentTestPrint(tx, device.machineId, device.id, normalizedKey);
      if (existingJob) {
        if (existingJob.status !== 'WAITING') {
          return {
            job: existingJob,
            idempotentReplay: true,
            shouldEnqueue: false
          };
        }

        // Existing job is still WAITING: re-validate binding, feature flag, lease, and conflicts before re-enqueueing.
        if (!isMultiPrinterDispatchEnabled(device.machineId)) {
          const err = new AppError('Multi-printer dispatch is disabled for this machine.', 403);
          err.code = 'DISPATCH_FEATURE_DISABLED';
          throw err;
        }
        if (
          existingJob.machineId !== device.machineId ||
          existingJob.printerDeviceId !== device.id ||
          device.status !== 'ACTIVE' ||
          !device.approvedAt ||
          typeof device.windowsPrinterName !== 'string' ||
          !device.windowsPrinterName.trim() ||
          existingJob.printerWindowsQueueName !== device.windowsPrinterName
        ) {
          const err = new AppError(
            'Printer mapping or approval state changed since this WAITING test job was created. Refusing replay dispatch.',
            409
          );
          err.code = 'PRINTER_QUEUE_SNAPSHOT_MISMATCH';
          throw err;
        }

        await assertNoActiveDispatchLease(tx, device.id, {}, new Date(), user, device.machineId);

        const conflictingJob = await tx.printJob.findFirst({
          where: {
            printerDeviceId: device.id,
            status: { in: ['WAITING', 'PRINTING'] },
            NOT: { shortId: existingJob.shortId }
          },
          select: { shortId: true, status: true }
        });
        if (conflictingJob) {
          const err = new AppError(
            `Printer already has a conflicting in-flight job (${conflictingJob.shortId}, status: ${conflictingJob.status}).`,
            409
          );
          err.code = 'DEVICE_JOB_IN_FLIGHT';
          throw err;
        }

        return {
          job: existingJob,
          idempotentReplay: true,
          shouldEnqueue: true
        };
      }

      // Fail closed if multi-printer feature gate or device approval/status is invalid.
      if (!isMultiPrinterDispatchEnabled(device.machineId)) {
        const err = new AppError('Multi-printer dispatch is disabled for this machine.', 403);
        err.code = 'DISPATCH_FEATURE_DISABLED';
        throw err;
      }

      if (
        device.status !== 'ACTIVE' ||
        !device.approvedAt ||
        typeof device.windowsPrinterName !== 'string' ||
        !device.windowsPrinterName.trim()
      ) {
        const err = new AppError('Selected physical printer is not active, approved, or mapped to a Windows queue.', 409);
        err.code = 'PRINTER_DEVICE_UNAVAILABLE';
        throw err;
      }

      // Never force-reconcile or release an existing dispatch lease.
      await assertNoActiveDispatchLease(tx, device.id, {}, new Date(), user, device.machineId);

      // Reject if any WAITING or PRINTING job is already in flight on this physical printer.
      const inFlightJob = await tx.printJob.findFirst({
        where: {
          printerDeviceId: device.id,
          status: { in: ['WAITING', 'PRINTING'] }
        },
        select: { shortId: true, status: true }
      });
      if (inFlightJob) {
        const err = new AppError(
          `Printer already has an in-flight job (${inFlightJob.shortId}, status: ${inFlightJob.status}).`,
          409
        );
        err.code = 'DEVICE_JOB_IN_FLIGHT';
        throw err;
      }

      const shortId = generateShortId();
      const nowIso = new Date().toISOString();
      const pdfBuffer = await buildDiagnosticPdfBuffer({
        machineId: device.machineId,
        printerDeviceId: device.id,
        windowsPrinterName: device.windowsPrinterName,
        shortId,
        timestampIso: nowIso
      });

      storedFile = await storage.saveGeneratedPdfBuffer(pdfBuffer, {
        filenamePrefix: `test_${shortId}`,
        baseUrl
      });

      const originalName = `s3k-test-print-${shortId}.pdf`;
      const document = await tx.document.create({
        data: {
          originalName,
          filename: storedFile.filename,
          mimetype: 'application/pdf',
          size: storedFile.size,
          pages: 1
        }
      });

      const printJob = await tx.printJob.create({
        data: {
          shortId,
          status: 'WAITING',
          cost: 0,
          isTest: true,
          machineId: device.machineId,
          printerDeviceId: device.id,
          printerWindowsQueueName: device.windowsPrinterName,
          customerId: null,
          documentId: document.id,
          paymentId: null,
          paymentMode: null,
          color: 'bw',
          duplex: 'single',
          copies: 1,
          pagesToPrint: 1,
          pageRangeType: 'all',
          customRange: null,
          paperSize: 'A4',
          paperType: 'plain',
          pricingSnapshot: JSON.stringify({
            isTest: true,
            diagnosticType: 'ADMIN_PRINTER_DEVICE_TEST_PRINT',

            nonCommercial: true,
            machineId: device.machineId,
            printerDeviceId: device.id,
            windowsPrinterName: device.windowsPrinterName,
            idempotencyKey: normalizedKey
          })
        },
        include: {
          document: true,
          printerDevice: true,
          machine: { select: { id: true, name: true, location: true } }
        }
      });

      await tx.activityLog.create({
        data: {
          action: IDEMPOTENCY_ACTION,
          userId: user.id,
          machineId: device.machineId,
          ipAddress: ipAddress || null,
          details: JSON.stringify({
            idempotencyKey: normalizedKey,
            printerDeviceId: device.id,
            windowsPrinterName: device.windowsPrinterName,
            shortId: printJob.shortId,
            printJobId: printJob.id,
            reason: normalizedReason
          })
        }
      });

      return { job: printJob, idempotentReplay: false, shouldEnqueue: true };
    });
  } catch (error) {
    if (storedFile?.filename) {
      await storage.deleteFile(storedFile.filename).catch(() => {});
    }
    throw error;
  }

  if (!txResult.shouldEnqueue) {
    return {
      job: txResult.job,
      idempotentReplay: txResult.idempotentReplay,
      enqueueFailed: false,
      dispatchState: txResult.job.status
    };
  }

  const rereadAuthoritativeJob = async (shortId) => {
    try {
      const found = await prisma.printJob.findUnique({
        where: { shortId },
        include: {
          document: true,
          printerDevice: true,
          machine: { select: { id: true, name: true, location: true } }
        }
      });
      if (!found) {
        return { ok: false, error: `Authoritative PrintJob lookup returned null for ${shortId}.` };
      }
      return { ok: true, job: found };
    } catch (readErr) {
      return { ok: false, error: readErr.message || 'Authoritative PrintJob lookup failed.' };
    }
  };

  if (typeof queue.enqueueTestPrintWithVerification === 'function') {
    const queueResult = await queue.enqueueTestPrintWithVerification(txResult.job.shortId, io);

    if (queueResult.outcome === 'QUEUE_WORKER_COMPLETED') {
      const reread = await rereadAuthoritativeJob(txResult.job.shortId);
      if (!reread.ok) {
        const errMsg = `BullMQ worker completed, but authoritative PrintJob reread failed (${reread.error}). Reconciliation required.`;
        await prisma.activityLog.create({
          data: {
            action: 'ADMIN_TEST_PRINT_RECOVERY_BLOCKED',
            userId: user.id,
            machineId: txResult.job.machineId,
            ipAddress: ipAddress || null,
            details: JSON.stringify({
              shortId: txResult.job.shortId,
              printJobId: txResult.job.id,
              printerDeviceId: txResult.job.printerDeviceId,
              idempotencyKey: normalizedKey,
              idempotentReplay: txResult.idempotentReplay,
              queueJobId: queueResult.queueJobId || `print_${txResult.job.shortId}`,
              outcome: queueResult.outcome,
              dispatchState: 'RECONCILIATION_REQUIRED',
              queueState: queueResult.queueState || 'completed',
              error: errMsg
            })
          }
        }).catch(() => {});

        return {
          job: txResult.job,
          idempotentReplay: txResult.idempotentReplay,
          enqueueFailed: true,
          blockedInQueue: true,
          retryable: false,
          dispatchState: 'RECONCILIATION_REQUIRED',
          queueState: queueResult.queueState || 'completed',
          enqueueError: errMsg
        };
      }

      const latestJob = reread.job;
      if (latestJob.status === 'COMPLETED') {
        return {
          job: latestJob,
          idempotentReplay: txResult.idempotentReplay,
          enqueueFailed: false,
          blockedInQueue: false,
          retryable: false,
          dispatchState: 'COMPLETED',
          queueState: queueResult.queueState || 'completed'
        };
      }

      const isTerminalFailed = ['FAILED', 'CANCELLED'].includes(latestJob.status);
      const resolvedDispatchState = isTerminalFailed ? latestJob.status : 'RECONCILIATION_REQUIRED';
      const reconciliationError = isTerminalFailed
        ? `BullMQ worker completed, but PrintJob ${latestJob.shortId} is in terminal ${latestJob.status} state; automatic re-dispatch refused.`
        : `BullMQ worker completed, but PrintJob ${latestJob.shortId} is still ${latestJob.status} in DB. Operator reconciliation required; automatic reprint refused.`;

      await prisma.activityLog.create({
        data: {
          action: 'ADMIN_TEST_PRINT_RECOVERY_BLOCKED',
          userId: user.id,
          machineId: latestJob.machineId,
          ipAddress: ipAddress || null,
          details: JSON.stringify({
            shortId: latestJob.shortId,
            printJobId: latestJob.id,
            printerDeviceId: latestJob.printerDeviceId,
            idempotencyKey: normalizedKey,
            idempotentReplay: txResult.idempotentReplay,
            queueJobId: queueResult.queueJobId || `print_${latestJob.shortId}`,
            outcome: queueResult.outcome,
            dbStatus: latestJob.status,
            dispatchState: resolvedDispatchState,
            queueState: queueResult.queueState || 'completed',
            error: reconciliationError
          })
        }
      }).catch(() => {});

      return {
        job: latestJob,
        idempotentReplay: txResult.idempotentReplay,
        enqueueFailed: true,
        blockedInQueue: true,
        retryable: false,
        dispatchState: resolvedDispatchState,
        queueState: queueResult.queueState || 'completed',
        enqueueError: reconciliationError
      };
    }

    if (queueResult.outcome === 'ALREADY_IN_PROGRESS_IN_MEMORY') {
      const reread = await rereadAuthoritativeJob(txResult.job.shortId);
      if (!reread.ok) {
        const errMsg = `In-memory job already claimed, and authoritative PrintJob reread failed (${reread.error}). Reconciliation required.`;
        await prisma.activityLog.create({
          data: {
            action: 'ADMIN_TEST_PRINT_RECOVERY_BLOCKED',
            userId: user.id,
            machineId: txResult.job.machineId,
            ipAddress: ipAddress || null,
            details: JSON.stringify({
              shortId: txResult.job.shortId,
              printJobId: txResult.job.id,
              printerDeviceId: txResult.job.printerDeviceId,
              idempotencyKey: normalizedKey,
              idempotentReplay: txResult.idempotentReplay,
              queueJobId: queueResult.queueJobId || `print_${txResult.job.shortId}`,
              outcome: queueResult.outcome,
              dispatchState: 'RECONCILIATION_REQUIRED',
              queueState: 'in_memory',
              error: errMsg
            })
          }
        }).catch(() => {});

        return {
          job: txResult.job,
          idempotentReplay: txResult.idempotentReplay,
          enqueueFailed: true,
          blockedInQueue: true,
          retryable: false,
          dispatchState: 'RECONCILIATION_REQUIRED',
          queueState: 'in_memory',
          enqueueError: errMsg
        };
      }

      const latestJob = reread.job;
      if (['PRINTING', 'COMPLETED'].includes(latestJob.status)) {
        return {
          job: latestJob,
          idempotentReplay: txResult.idempotentReplay,
          enqueueFailed: false,
          blockedInQueue: false,
          retryable: false,
          dispatchState: latestJob.status,
          queueState: 'in_memory'
        };
      }

      const isTerminalFailed = ['FAILED', 'CANCELLED'].includes(latestJob.status);
      const resolvedDispatchState = isTerminalFailed ? latestJob.status : 'RECONCILIATION_REQUIRED';
      const errMsg = isTerminalFailed
        ? `PrintJob ${latestJob.shortId} is in terminal ${latestJob.status} state; automatic re-dispatch refused.`
        : `In-memory atomic claim did not acquire WAITING lock, and authoritative PrintJob ${latestJob.shortId} status is ${latestJob.status}. Reconciliation required.`;

      await prisma.activityLog.create({
        data: {
          action: 'ADMIN_TEST_PRINT_RECOVERY_BLOCKED',
          userId: user.id,
          machineId: latestJob.machineId,
          ipAddress: ipAddress || null,
          details: JSON.stringify({
            shortId: latestJob.shortId,
            printJobId: latestJob.id,
            printerDeviceId: latestJob.printerDeviceId,
            idempotencyKey: normalizedKey,
            idempotentReplay: txResult.idempotentReplay,
            queueJobId: queueResult.queueJobId || `print_${latestJob.shortId}`,
            outcome: queueResult.outcome,
            dbStatus: latestJob.status,
            dispatchState: resolvedDispatchState,
            queueState: 'in_memory',
            error: errMsg
          })
        }
      }).catch(() => {});

      return {
        job: latestJob,
        idempotentReplay: txResult.idempotentReplay,
        enqueueFailed: true,
        blockedInQueue: true,
        retryable: false,
        dispatchState: resolvedDispatchState,
        queueState: 'in_memory',
        enqueueError: errMsg
      };
    }

    if (['ENQUEUED', 'ALREADY_QUEUED', 'DISPATCHED_IN_MEMORY'].includes(queueResult.outcome)) {
      return {
        job: txResult.job,
        idempotentReplay: txResult.idempotentReplay,
        enqueueFailed: false,
        blockedInQueue: false,
        retryable: false,
        dispatchState: queueResult.dispatchState,
        queueState: queueResult.queueState || null
      };
    }

    const isBlockedInQueue = ['FAILED_IN_QUEUE', 'AMBIGUOUS'].includes(queueResult.outcome);
    const auditAction = isBlockedInQueue || queueResult.outcome === 'UNVERIFIED'
      ? 'ADMIN_TEST_PRINT_RECOVERY_BLOCKED'
      : 'ADMIN_TEST_PRINT_ENQUEUE_FAILED';
    const errorMessage = queueResult.failedReason || queueResult.reason || queueResult.error || 'Queue dispatch verification failed.';

    await prisma.activityLog.create({
      data: {
        action: auditAction,
        userId: user.id,
        machineId: txResult.job.machineId,
        ipAddress: ipAddress || null,
        details: JSON.stringify({
          shortId: txResult.job.shortId,
          printJobId: txResult.job.id,
          printerDeviceId: txResult.job.printerDeviceId,
          idempotencyKey: normalizedKey,
          idempotentReplay: txResult.idempotentReplay,
          queueJobId: queueResult.queueJobId || `print_${txResult.job.shortId}`,
          outcome: queueResult.outcome,
          dispatchState: queueResult.dispatchState,
          queueState: queueResult.queueState || null,
          error: errorMessage
        })
      }
    }).catch(() => {});

    return {
      job: txResult.job,
      idempotentReplay: txResult.idempotentReplay,
      enqueueFailed: true,
      blockedInQueue: isBlockedInQueue,
      retryable: Boolean(queueResult.retryable),
      dispatchState: queueResult.dispatchState,
      queueState: queueResult.queueState || null,
      enqueueError: errorMessage
    };
  }

  try {
    await queue.startPrintingProcess(txResult.job.shortId, io);
    return {
      job: txResult.job,
      idempotentReplay: txResult.idempotentReplay,
      enqueueFailed: false,
      blockedInQueue: false,
      retryable: false,
      dispatchState: 'QUEUED'
    };
  } catch (enqueueError) {
    await prisma.activityLog.create({
      data: {
        action: 'ADMIN_TEST_PRINT_ENQUEUE_FAILED',
        userId: user.id,
        machineId: txResult.job.machineId,
        ipAddress: ipAddress || null,
        details: JSON.stringify({
          shortId: txResult.job.shortId,
          printJobId: txResult.job.id,
          printerDeviceId: txResult.job.printerDeviceId,
          idempotencyKey: normalizedKey,
          idempotentReplay: txResult.idempotentReplay,
          error: enqueueError.message
        })
      }
    }).catch(() => {});

    return {
      job: txResult.job,
      idempotentReplay: txResult.idempotentReplay,
      enqueueFailed: true,
      blockedInQueue: false,
      retryable: true,
      dispatchState: txResult.job.status,
      enqueueError: enqueueError.message
    };
  }
}

module.exports = {
  IDEMPOTENCY_ACTION,
  buildDiagnosticPdfBuffer,
  createAuditableTestPrintJob
};
