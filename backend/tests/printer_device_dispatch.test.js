process.env.NODE_ENV = 'test';
process.env.QUEUE_REDIS_REQUIRED = 'false';

jest.mock('../src/utils/prisma', () => ({
  printJob: {
    findUnique: jest.fn(),
    updateMany: jest.fn(),
    findMany: jest.fn()
  },
  printHistory: { create: jest.fn() },
  payment: {
    updateMany: jest.fn(),
    findUnique: jest.fn()
  },
  refund: {
    findFirst: jest.fn(),
    create: jest.fn()
  },
  reconciliationRecord: {
    findFirst: jest.fn(),
    create: jest.fn()
  },
  $transaction: jest.fn(),
  $executeRawUnsafe: jest.fn().mockResolvedValue(1)
}));

jest.mock('../src/services/redisClient', () => ({ connection: null }));
jest.mock('../src/utils/stateMachine', () => ({
  isValidJobTransition: jest.fn(() => true)
}));
jest.mock('../src/modules/payments/payments.service', () => ({
  refundPayment: jest.fn().mockResolvedValue({ status: 'REFUNDED' })
}));

const prisma = require('../src/utils/prisma');
const queueService = require('../src/services/queueService');
const paymentsService = require('../src/modules/payments/payments.service');

const makeDeviceJob = (overrides = {}) => ({
  id: 'db-job-1',
  shortId: 'JOB_DEVICE_001',
  machineId: 'machine-a',
  printerDeviceId: 'device-epson',
  printerWindowsQueueName: 'Epson L6460',
  status: 'WAITING',
  pagesToPrint: 2,
  color: 'color',
  duplex: 'single',
  copies: 1,
  pageRangeType: 'all',
  customRange: null,
  cost: 20,
  paymentId: 'payment-default',
  payment: { id: 'payment-default', status: 'SUCCESS', authorizedPrintAttempts: 0, legacyAttemptsUnknown: false },
  encryptedKey: 'encrypted-key',
  iv: 'iv-data',
  document: {
    filename: 'https://storage.example.test/job.pdf',
    originalName: 'document.pdf'
  },
  printerDevice: {
    id: 'device-epson',
    machineId: 'machine-a',
    windowsPrinterName: 'Epson L6460',
    status: 'ACTIVE',
    approvedAt: new Date('2026-11-19T00:00:00.000Z')
  },
  ...overrides
});

const createIo = () => {
  const room = { emit: jest.fn() };
  return {
    io: { to: jest.fn(() => room) },
    room
  };
};

describe('Backend device-bound PrintJob dispatch gate', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.ENABLE_MULTI_PRINTER_DISPATCH = 'true';
    prisma.printJob.updateMany.mockResolvedValue({ count: 1 });
    prisma.printJob.findMany.mockResolvedValue([]);
    prisma.payment.updateMany.mockResolvedValue({ count: 1 });
    prisma.payment.findUnique.mockResolvedValue({ status: 'SUCCESS', authorizedPrintAttempts: 0, legacyAttemptsUnknown: false });
    prisma.reconciliationRecord.findFirst.mockResolvedValue(null);
    prisma.printHistory.create.mockResolvedValue({ id: 'history-1' });
    prisma.refund.findFirst.mockResolvedValue(null);
    prisma.refund.create.mockResolvedValue({ id: 'refund-failed-1', status: 'FAILED' });
    prisma.reconciliationRecord.create.mockResolvedValue({ id: 'rec-1' });
    prisma.$executeRawUnsafe.mockResolvedValue(1);
    prisma.$transaction.mockImplementation(async (callback) => callback(prisma));
    paymentsService.refundPayment.mockResolvedValue({ status: 'REFUNDED' });
  });

  afterAll(() => {
    delete process.env.ENABLE_MULTI_PRINTER_DISPATCH;
  });

  test('emits a device-bound job using only the approved database PrinterDevice mapping', async () => {
    const job = makeDeviceJob();
    prisma.printJob.findUnique
      .mockResolvedValueOnce(job)
      .mockResolvedValueOnce(job);
    const { io, room } = createIo();

    await queueService.startPrintingProcess(job.shortId, io);

    expect(prisma.printJob.updateMany).toHaveBeenCalledWith({
      where: {
        shortId: job.shortId,
        status: 'WAITING',
        printerDeviceId: 'device-epson',
        printAttempts: { lt: 3 },
        legacyAttemptsUnknown: false
      },
      data: {
        status: 'PRINTING',
        printAttempts: { increment: 1 },
        reservedForRetry: false
      }
    });
    expect(io.to).toHaveBeenCalledWith('machine_machine-a');
    expect(room.emit).toHaveBeenCalledWith('physical_print_job', expect.objectContaining({
      jobId: job.shortId,
      printerDeviceId: 'device-epson',
      windowsPrinterName: 'Epson L6460'
    }));
  });

  test('cancels a paid device-bound job and refunds when the feature gate is disabled', async () => {
    process.env.ENABLE_MULTI_PRINTER_DISPATCH = 'false';
    const job = makeDeviceJob({
      paymentId: 'payment-1',
      payment: { id: 'payment-1', status: 'SUCCESS' }
    });
    prisma.printJob.findUnique.mockResolvedValueOnce(job);
    const { io, room } = createIo();

    await queueService.startPrintingProcess(job.shortId, io);

    expect(prisma.printJob.updateMany).toHaveBeenCalledWith({
      where: {
        shortId: job.shortId,
        status: 'WAITING',
        printerDeviceId: 'device-epson'
      },
      data: { status: 'CANCELLED', reservedForRetry: false }
    });
    expect(prisma.printHistory.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        printJobId: job.id,
        success: false,
        errorDetails: expect.stringContaining('DISPATCH_FEATURE_DISABLED')
      })
    });
    expect(paymentsService.refundPayment).toHaveBeenCalledWith(
      job.shortId,
      null,
      expect.stringContaining('DISPATCH_FEATURE_DISABLED'),
      expect.objectContaining({
        initiatedBy: 'SYSTEM',
        preserveJobStatus: true,
        idempotencyKey: expect.stringContaining(job.id)
      })
    );
    expect(room.emit).toHaveBeenCalledWith('job_status_changed', expect.objectContaining({
      shortId: job.shortId,
      status: 'CANCELLED',
      code: 'DISPATCH_FEATURE_DISABLED'
    }));
    expect(room.emit).not.toHaveBeenCalledWith('physical_print_job', expect.any(Object));
  });

  test('cancels and refunds a job when its stored Windows queue snapshot no longer matches the current mapping', async () => {
    const job = makeDeviceJob({
      paymentId: 'payment-snapshot',
      payment: { id: 'payment-snapshot', status: 'SUCCESS' },
      printerDevice: {
        ...makeDeviceJob().printerDevice,
        windowsPrinterName: 'Epson L6460 (Copy 1)'
      }
    });
    prisma.printJob.findUnique.mockResolvedValueOnce(job);
    const { io, room } = createIo();

    await queueService.startPrintingProcess(job.shortId, io);

    expect(prisma.printJob.updateMany).toHaveBeenCalledWith({
      where: {
        shortId: job.shortId,
        status: 'WAITING',
        printerDeviceId: 'device-epson'
      },
      data: { status: 'CANCELLED', reservedForRetry: false }
    });
    expect(paymentsService.refundPayment).toHaveBeenCalledWith(
      job.shortId,
      null,
      expect.stringContaining('PRINTER_QUEUE_SNAPSHOT_MISMATCH'),
      expect.objectContaining({ preserveJobStatus: true })
    );
    expect(room.emit).not.toHaveBeenCalledWith('physical_print_job', expect.any(Object));
  });

  test('cancels a paid job when its device is not ACTIVE or lacks approval evidence', async () => {
    const job = makeDeviceJob({
      paymentId: 'payment-2',
      payment: { id: 'payment-2', status: 'SUCCESS' },
      printerDevice: {
        ...makeDeviceJob().printerDevice,
        status: 'PENDING_APPROVAL',
        approvedAt: null
      }
    });
    prisma.printJob.findUnique.mockResolvedValueOnce(job);
    const { io, room } = createIo();

    await queueService.startPrintingProcess(job.shortId, io);

    expect(prisma.printJob.updateMany).toHaveBeenCalledWith({
      where: {
        shortId: job.shortId,
        status: 'WAITING',
        printerDeviceId: 'device-epson'
      },
      data: { status: 'CANCELLED', reservedForRetry: false }
    });
    expect(paymentsService.refundPayment).toHaveBeenCalledTimes(1);
    expect(room.emit).not.toHaveBeenCalledWith('physical_print_job', expect.any(Object));
  });

  test('fails a claimed job and refunds if the mapping changes before Agent emission', async () => {
    const initial = makeDeviceJob();
    const changed = makeDeviceJob({
      printerDevice: {
        ...initial.printerDevice,
        status: 'DISABLED'
      }
    });
    prisma.printJob.findUnique
      .mockResolvedValueOnce(initial)
      .mockResolvedValueOnce(changed);
    prisma.printJob.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 1 });
    const { io, room } = createIo();

    await queueService.startPrintingProcess(initial.shortId, io);

    expect(prisma.printJob.updateMany).toHaveBeenNthCalledWith(2, {
      where: {
        shortId: initial.shortId,
        status: 'PRINTING',
        printerDeviceId: 'device-epson'
      },
      data: { status: 'FAILED' }
    });
    expect(prisma.printHistory.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        printJobId: initial.id,
        success: false,
        errorDetails: expect.stringContaining('PRINTER_DEVICE_CHANGED_BEFORE_DISPATCH')
      })
    });
    expect(room.emit).toHaveBeenCalledWith('job_status_changed', expect.objectContaining({
      shortId: initial.shortId,
      status: 'FAILED',
      code: 'PRINTER_DEVICE_CHANGED_BEFORE_DISPATCH'
    }));
    expect(room.emit).not.toHaveBeenCalledWith('physical_print_job', expect.any(Object));
  });

  test('keeps legacy Machine-level jobs on the old path even when multi-printer gate is disabled', async () => {
    process.env.ENABLE_MULTI_PRINTER_DISPATCH = 'false';
    const legacy = makeDeviceJob({
      shortId: 'JOB_LEGACY_001',
      printerDeviceId: null,
      printerDevice: null
    });
    prisma.printJob.findUnique
      .mockResolvedValueOnce(legacy)
      .mockResolvedValueOnce(legacy);
    const { io, room } = createIo();

    await queueService.startPrintingProcess(legacy.shortId, io);

    expect(prisma.printJob.updateMany).toHaveBeenCalledWith({
      where: {
        shortId: legacy.shortId,
        status: 'WAITING',
        printerDeviceId: null,
        printAttempts: { lt: 3 },
        legacyAttemptsUnknown: false
      },
      data: {
        status: 'PRINTING',
        printAttempts: { increment: 1 },
        reservedForRetry: false
      }
    });
    const emitted = room.emit.mock.calls.find(([event]) => event === 'physical_print_job');
    expect(emitted).toBeDefined();
    expect(emitted[1].printerDeviceId).toBeUndefined();
    expect(emitted[1].windowsPrinterName).toBeUndefined();
  });

  test('quarantines a timed-out automatic refund as OUTCOME_UNKNOWN without allowing blind retry', async () => {
    process.env.ENABLE_MULTI_PRINTER_DISPATCH = 'false';
    const refundError = new Error('Gateway network timeout during automatic refund');
    paymentsService.refundPayment.mockRejectedValueOnce(refundError);

    const job = makeDeviceJob({
      paymentId: 'payment-failed-refund',
      payment: { id: 'payment-failed-refund', amount: 25, currency: 'INR', status: 'SUCCESS' }
    });
    prisma.printJob.findUnique
      .mockResolvedValueOnce(job)
      .mockResolvedValueOnce(job);

    const { io, room } = createIo();
    await queueService.startPrintingProcess(job.shortId, io);

    // Job is cancelled because per-printer dispatch is not enabled.
    expect(prisma.printJob.updateMany).toHaveBeenCalledWith({
      where: {
        shortId: job.shortId,
        status: 'WAITING',
        printerDeviceId: job.printerDeviceId
      },
      data: { status: 'CANCELLED', reservedForRetry: false }
    });

    // Refund is attempted once with the stable idempotency key.
    expect(paymentsService.refundPayment).toHaveBeenCalledWith(
      job.shortId,
      null,
      expect.stringContaining('DISPATCH_FEATURE_DISABLED'),
      expect.objectContaining({
        preserveJobStatus: true,
        idempotencyKey: `device_dispatch_blocked_${job.id}_${job.paymentId}`
      })
    );

    // A timeout is an ambiguous gateway outcome, not proof of failure.
    // Keep the durable refund PROCESSING and prohibit automatic retry.
    expect(prisma.refund.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        paymentId: 'payment-failed-refund',
        printJobId: job.id,
        status: 'PROCESSING',
        retryEligible: false,
        failureReason: refundError.message,
        initiatedBy: 'SYSTEM'
      })
    });

    // Fence the ambiguous gateway outcome for operator/reconciliation inquiry.
    expect(prisma.reconciliationRecord.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        paymentId: 'payment-failed-refund',
        refundId: 'refund-failed-1',
        printJobId: job.id,
        status: 'PENDING_RECONCILIATION',
        discrepancyType: 'AMBIGUOUS_GATEWAY_OUTCOME',
        dispatchState: 'OUTCOME_UNKNOWN',
        details: expect.stringContaining('Gateway network timeout')
      })
    });

    expect(room.emit).not.toHaveBeenCalledWith('physical_print_job', expect.any(Object));
  });
});
describe('Stale PRINTING job recovery safety', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    prisma.printJob.findMany.mockResolvedValue([]);
    prisma.reconciliationRecord.findFirst.mockResolvedValue(null);
    prisma.reconciliationRecord.create.mockResolvedValue({ id: 'review-1' });
  });

  test('keeps a stale PRINTING job unchanged and creates a durable operator-review record', async () => {
    const now = new Date('2026-12-02T00:00:00.000Z');
    const job = makeDeviceJob({
      id: 'stuck-cash-job',
      shortId: 'STUCK001',
      status: 'PRINTING',
      updatedAt: new Date(now.getTime() - 20 * 60 * 1000),
      paymentId: 'cash-payment-1',
      paymentMode: 'CASH_AT_COUNTER',
      payment: {
        id: 'cash-payment-1',
        status: 'SUCCESS',
        paymentMethod: 'cash',
        gatewayOrderId: 'cash_order_STUCK001'
      }
    });
    prisma.printJob.findMany.mockResolvedValue([job]);

    const result = await queueService.flagStuckJobsForOperatorReview({
      now,
      staleMs: 15 * 60 * 1000
    });

    expect(result).toMatchObject({ scannedCount: 1, createdCount: 1, failedCount: 0 });
    expect(prisma.reconciliationRecord.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        paymentId: 'cash-payment-1',
        printJobId: 'stuck-cash-job',
        status: 'MANUAL_REVIEW_REQUIRED',
        discrepancyType: 'STUCK_PRINT_JOB_REQUIRES_OPERATOR_REVIEW'
      })
    });
    expect(prisma.printJob.updateMany).not.toHaveBeenCalled();
    expect(paymentsService.refundPayment).not.toHaveBeenCalled();
    expect(prisma.printHistory.create).not.toHaveBeenCalled();
  });

  test('blocked cash dispatch creates manual settlement review instead of a Cashfree refund', async () => {
    process.env.ENABLE_MULTI_PRINTER_DISPATCH = 'false';
    prisma.printJob.findUnique.mockReset();
    prisma.printJob.updateMany.mockResolvedValue({ count: 1 });
    prisma.printHistory.create.mockResolvedValue({ id: 'history-cash-blocked' });
    prisma.reconciliationRecord.findFirst.mockResolvedValue(null);
    prisma.reconciliationRecord.create.mockResolvedValue({ id: 'cash-review-1' });
    prisma.refund.findFirst.mockClear();
    prisma.refund.create.mockClear();
    paymentsService.refundPayment.mockClear();

    const job = makeDeviceJob({
      id: 'blocked-cash-job',
      shortId: 'CASHBLK1',
      paymentId: 'blocked-cash-payment',
      paymentMode: 'CASH_AT_COUNTER',
      payment: {
        id: 'blocked-cash-payment',
        amount: 2,
        currency: 'INR',
        status: 'SUCCESS',
        paymentMethod: 'cash',
        gatewayOrderId: 'cash_order_CASHBLK1'
      }
    });
    prisma.printJob.findUnique
      .mockResolvedValueOnce(job)
      .mockResolvedValueOnce(job);

    const { io } = createIo();
    await queueService.startPrintingProcess(job.shortId, io);

    expect(prisma.reconciliationRecord.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        paymentId: 'blocked-cash-payment',
        printJobId: 'blocked-cash-job',
        status: 'MANUAL_REVIEW_REQUIRED',
        discrepancyType: 'CASH_REFUND_REQUIRES_MANUAL_SETTLEMENT'
      })
    });
    expect(paymentsService.refundPayment).not.toHaveBeenCalled();
    expect(prisma.refund.findFirst).not.toHaveBeenCalled();
    expect(prisma.refund.create).not.toHaveBeenCalled();
    delete process.env.ENABLE_MULTI_PRINTER_DISPATCH;
  });
  test('does not duplicate an unresolved operator-review record', async () => {
    const job = makeDeviceJob({
      id: 'stuck-job-existing-review',
      shortId: 'STUCK002',
      status: 'PRINTING',
      updatedAt: new Date('2026-12-01T00:00:00.000Z')
    });
    prisma.printJob.findMany.mockResolvedValue([job]);
    prisma.reconciliationRecord.findFirst.mockResolvedValue({ id: 'existing-review' });

    const result = await queueService.flagStuckJobsForOperatorReview({
      now: new Date('2026-12-02T00:00:00.000Z'),
      staleMs: 15 * 60 * 1000
    });

    expect(result).toMatchObject({ scannedCount: 1, createdCount: 0, alreadyOpenCount: 1 });
    expect(prisma.reconciliationRecord.create).not.toHaveBeenCalled();
  });
});
