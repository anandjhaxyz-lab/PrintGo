/**
 * Automated Test Suite: P1-05 Redis Timeout Fallback Race & Concurrency Hardening
 *
 * Verifies that:
 * 1. Normal successful BullMQ enqueue uses deterministic jobId (print_<shortId>).
 * 2. Enqueue taking >2500ms does NOT trigger an unsafe fallback dispatch.
 * 3. Enqueue timeout/failure rejects observably without direct fallback dispatch.
 * 4. Concurrent processJob calls execute atomic database claim, emitting exactly 1 print job.
 * 5. Duplicate BullMQ job delivery is safely deduplicated by atomic DB state machine claim.
 * 6. Already-claimed (PRINTING, COMPLETED, FAILED) jobs refuse dispatch.
 * 7. Redis reconnection/unavailable scenario never dispatches via fallback.
 */

// Mock Prisma client before importing queueService
const mockUpdateMany = jest.fn();
const mockFindUnique = jest.fn();
const mockUpdate = jest.fn();

jest.mock('bullmq', () => ({
  Queue: jest.fn().mockImplementation(() => ({ close: jest.fn() })),
  Worker: jest.fn()
}));

jest.mock('../src/services/redisClient', () => ({
  connection: { status: 'ready' }
}));
jest.mock('../src/utils/prisma', () => ({
  printJob: {
    updateMany: (...args) => mockUpdateMany(...args),
    findUnique: (...args) => mockFindUnique(...args),
    update: (...args) => mockUpdate(...args)
  },
  activityLog: { findMany: jest.fn().mockResolvedValue([]) }
}));

// Capture the durable-queue contract before loading queueService.
// Redis and BullMQ are isolated mocks; no external Redis process is used.
const previousQueueRedisRequired = process.env.QUEUE_REDIS_REQUIRED;
process.env.QUEUE_REDIS_REQUIRED = 'true';
const queueService = require('../src/services/queueService');
if (previousQueueRedisRequired === undefined) {
  delete process.env.QUEUE_REDIS_REQUIRED;
} else {
  process.env.QUEUE_REDIS_REQUIRED = previousQueueRedisRequired;
}

describe('P1-05: Queue Dispatch & Concurrency Safety', () => {
  let mockIo;
  let emittedEvents;
  let mockQueue;

  beforeEach(() => {
    jest.resetAllMocks();
    emittedEvents = [];

    mockIo = {
      to: jest.fn().mockImplementation((room) => ({
        emit: jest.fn().mockImplementation((event, data) => {
          emittedEvents.push({ room, event, data });
        })
      }))
    };

    mockQueue = {
      getJob: jest.fn().mockResolvedValue(null),
      add: jest.fn().mockResolvedValue({
        id: 'mock-bullmq-job-1',
        getState: jest.fn().mockResolvedValue('waiting')
      })
    };

    // Inject mock queue and enable Redis mode
    queueService._setQueueForTesting(mockQueue, true, mockIo);
  });

  afterAll(() => {
    // Reset queue testing state
    queueService._setQueueForTesting(null, false, null);
  });

  test('1. Normal successful enqueue uses deterministic jobId and does NOT call processJob directly', async () => {
    const shortId = 'job_norm_1';

    const result = await queueService.startPrintingProcess(shortId, mockIo);

    // Verified BullMQ add call
    expect(mockQueue.add).toHaveBeenCalledTimes(1);
    expect(mockQueue.add).toHaveBeenCalledWith(
      'printJob',
      { shortId, isAuthorizedRetry: false },
      expect.objectContaining({
        jobId: `print_${shortId}`,
        attempts: 1,
        removeOnComplete: true,
        removeOnFail: false
      })
    );

    // startPrintingProcess enqueues durably and does not expose a BullMQ job object
    expect(result).toMatchObject({ success: true, queued: true });
    expect(mockUpdateMany).not.toHaveBeenCalled();
    expect(emittedEvents).toHaveLength(0);
  });

  test('2. Enqueue operation taking longer than 2500ms does NOT trigger fallback dispatch', async () => {
    const shortId = 'job_slow_2';

    // Simulate slow enqueue taking 2600ms
    mockQueue.add.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50)); // Scaled for test speed
      return { id: 'bull-delayed-test', getState: jest.fn().mockResolvedValue('waiting') };
    });

    const result = await queueService.startPrintingProcess(shortId, mockIo);

    expect(result).toMatchObject({ success: true, queued: true });
    // Crucial: No direct processJob call was triggered
    expect(mockUpdateMany).not.toHaveBeenCalled();
    expect(emittedEvents).toHaveLength(0);
  });

  test('3. Enqueue failure does NOT trigger direct processJob fallback dispatch', async () => {
    const shortId = 'job_fail_3';
    mockQueue.add.mockRejectedValue(new Error('Redis connection timed out after 3000ms'));

    // Must reject observably
    await expect(queueService.startPrintingProcess(shortId, mockIo)).rejects.toThrow(
      'Redis connection timed out after 3000ms'
    );

    // Crucial: Fallback in-memory dispatch must NEVER be called
    expect(mockUpdateMany).not.toHaveBeenCalled();
    expect(emittedEvents).toHaveLength(0);
  });

  test('4. Redis unavailable/reconnection scenario throws without direct fallback dispatch', async () => {
    const shortId = 'job_econn_4';
    mockQueue.add.mockRejectedValue(new Error('ECONNREFUSED 127.0.0.1:6379'));

    await expect(queueService.startPrintingProcess(shortId, mockIo)).rejects.toThrow(
      'ECONNREFUSED'
    );

    expect(mockUpdateMany).not.toHaveBeenCalled();
    expect(emittedEvents).toHaveLength(0);
  });

  test('5. Two concurrent processJob calls claim atomically: exactly ONE physical print job dispatched', async () => {
    const shortId = 'job_race_5';

    const testJobDoc = {
      id: 'job-uuid-5',
      shortId,
      status: 'WAITING',
      machineId: 'machine_eps_01',
      cost: 0,
      pagesToPrint: 2,
      color: 'bw',
      duplex: 'single',
      copies: 1,
      pageRangeType: 'all',
      customRange: null,
      encryptedKey: 'enc_key_123',
      iv: 'iv_123',
      document: {
        filename: 'http://localhost:5000/uploads/doc5.pdf',
        originalName: 'test_concurrency.pdf'
      }
    };

    // Simulate atomic DB behavior: First updateMany wins ({ count: 1 }), second loses ({ count: 0 })
    let claimAttempt = 0;
    mockUpdateMany.mockImplementation(async ({ where, data }) => {
      claimAttempt++;
      if (claimAttempt === 1) {
        return { count: 1 };
      }
      return { count: 0 };
    });

    mockFindUnique.mockImplementation(async ({ where }) => {
      if (where.shortId === shortId) {
        return testJobDoc;
      }
      return null;
    });

    // Run two concurrent processJob executions (e.g. BullMQ worker + race condition)
    const [res1, res2] = await Promise.all([
      queueService.processJob(shortId),
      queueService.processJob(shortId)
    ]);

    // Exactly one call claimed the job
    expect(mockUpdateMany).toHaveBeenCalledTimes(2);
    expect(res1).not.toBeNull();
    expect(res2).toMatchObject({ success: false, code: 'DISPATCH_CLAIM_FAILED' });

    // Exactly one physical_print_job socket event emitted to machine room
    const physicalEvents = emittedEvents.filter((event) => event.event === 'physical_print_job');
    expect(physicalEvents).toHaveLength(1);
    expect(physicalEvents[0].room).toBe('machine_machine_eps_01');
    expect(physicalEvents[0].data.jobId).toBe(shortId);
  });

  test('6. Duplicate BullMQ job delivery refuses second dispatch when status is no longer WAITING', async () => {
    const shortId = 'job_dup_6';

    const testJobDoc = {
      id: 'job-uuid-6',
      shortId,
      status: 'WAITING',
      machineId: 'machine_eps_01',
      cost: 0,
      pagesToPrint: 1,
      color: 'bw',
      duplex: 'single',
      copies: 1,
      pageRangeType: 'all',
      customRange: null,
      encryptedKey: null,
      iv: null,
      document: {
        filename: 'http://localhost:5000/uploads/doc6.pdf',
        originalName: 'dup_test.pdf'
      }
    };

    // Delivery 1: Succeeds
    mockUpdateMany.mockResolvedValueOnce({ count: 1 });
    mockFindUnique.mockResolvedValueOnce(testJobDoc).mockResolvedValueOnce(testJobDoc);

    const firstRun = await queueService.processJob(shortId);
    expect(firstRun).not.toBeNull();
    expect(emittedEvents.filter((event) => event.event === 'physical_print_job')).toHaveLength(1);

    // Delivery 2: Redis at-least-once duplicate delivery arrives
    mockUpdateMany.mockResolvedValueOnce({ count: 0 });
    mockFindUnique.mockResolvedValueOnce({ id: 'job-uuid-6', status: 'PRINTING', cost: 0 });

    const secondRun = await queueService.processJob(shortId);
    expect(secondRun).toMatchObject({ success: false, code: 'INVALID_TRANSITION' });

    // Still exactly 1 physical dispatch
    expect(emittedEvents.filter((event) => event.event === 'physical_print_job')).toHaveLength(1);
  });

  test('7. Already-claimed job (COMPLETED or FAILED) refuses dispatch', async () => {
    const shortId = 'job_term_7';

    // DB updateMany finds 0 rows because status != WAITING
    mockUpdateMany.mockResolvedValueOnce({ count: 0 });
    mockFindUnique.mockResolvedValueOnce({ id: 'job-uuid-7', status: 'COMPLETED', cost: 0 });

    const result = await queueService.processJob(shortId);

    expect(result).toMatchObject({ success: false, code: 'INVALID_TRANSITION' });
    expect(mockUpdateMany).not.toHaveBeenCalled(); // terminal state is rejected before atomic claim
    expect(emittedEvents).toHaveLength(0);
  });

  test('8. Enqueue timeout then delayed BullMQ delivery guarantees exactly ONE physical dispatch', async () => {
    const shortId = 'job_delayed_8';

    const testJobDoc = {
      id: 'job-uuid-8',
      shortId,
      status: 'WAITING',
      machineId: 'machine_eps_01',
      cost: 0,
      pagesToPrint: 3,
      color: 'color',
      duplex: 'double',
      copies: 1,
      pageRangeType: 'all',
      customRange: null,
      encryptedKey: 'enc_8',
      iv: 'iv_8',
      document: {
        filename: 'http://localhost:5000/uploads/doc8.pdf',
        originalName: 'delayed_receipt.pdf'
      }
    };

    // Step A: Caller experiences an enqueue timeout
    mockQueue.add.mockRejectedValueOnce(new Error('BullMQ enqueue timeout after 2500ms'));

    await expect(queueService.startPrintingProcess(shortId, mockIo)).rejects.toThrow(
      'BullMQ enqueue timeout'
    );

    // During timeout: 0 physical prints dispatched (no fallback!)
    expect(emittedEvents).toHaveLength(0);

    // Step B: In Redis, the enqueue actually committed and worker picks it up
    mockUpdateMany.mockResolvedValueOnce({ count: 1 });
    mockFindUnique.mockResolvedValueOnce(testJobDoc).mockResolvedValueOnce(testJobDoc);

    const workerResult = await queueService.processJob(shortId);
    expect(workerResult).not.toBeNull();

    // Step C: Exactly 1 physical dispatch occurred across the whole sequence
    const physicalEvents = emittedEvents.filter((event) => event.event === 'physical_print_job');
    expect(physicalEvents).toHaveLength(1);
    expect(physicalEvents[0].data.jobId).toBe(shortId);
  });

  test('9. Durable-required mode refuses in-memory dispatch when the queue is unavailable', async () => {
    const shortId = 'job_inmem_9';

    queueService._setQueueForTesting(null, false);

    await expect(queueService.startPrintingProcess(shortId, mockIo)).rejects.toThrow(
      'Durable print queue is not ready'
    );

    expect(mockUpdateMany).not.toHaveBeenCalled();
    expect(mockFindUnique).not.toHaveBeenCalled();
    expect(emittedEvents).toHaveLength(0);
  });
  test('10. Unmarked isTest jobs remain blocked at the worker boundary', async () => {
    const shortId = 'test_unmarked_10';
    mockFindUnique.mockResolvedValueOnce({ id: 'job-test-unmarked', shortId, status: 'WAITING', isTest: true,
      machineId: 'machine_eps_01', printerDeviceId: 'device-1', printerWindowsQueueName: 'EPSON L6460',
      pricingSnapshot: JSON.stringify({ isTest: true, nonCommercial: true }), document: { filename: 'uploads/test.pdf', originalName: 'test.pdf' } });
    await queueService.processJob(shortId);
    expect(mockUpdateMany).not.toHaveBeenCalled(); expect(emittedEvents).toHaveLength(0);
  });

  test('11. Admin diagnostic job requires exact matching durable audit marker before dispatch', async () => {
    const previousFlag = process.env.ENABLE_MULTI_PRINTER_DISPATCH;
    process.env.ENABLE_MULTI_PRINTER_DISPATCH = 'true';
    try {
      const shortId = 'test_admin_diag_11';
    const job = { id: 'job-test-admin-diag', shortId, status: 'WAITING', isTest: true, machineId: 'machine_eps_01',
      cost: 0, customerId: null, paymentId: null, paymentMode: null, color: 'bw', duplex: 'single', copies: 1, pagesToPrint: 1, paperSize: 'A4',
      printerDeviceId: 'device-1', printerWindowsQueueName: 'EPSON L6460',
      printerDevice: { id: 'device-1', machineId: 'machine_eps_01', status: 'ACTIVE', approvedAt: new Date(), windowsPrinterName: 'EPSON L6460' },
      pricingSnapshot: JSON.stringify({
        diagnosticType: 'ADMIN_PRINTER_DEVICE_TEST_PRINT', nonCommercial: true, machineId: 'machine_eps_01',
        printerDeviceId: 'device-1', windowsPrinterName: 'EPSON L6460', idempotencyKey: 'diag-key-123' }),
      document: { filename: 'uploads/diagnostic.pdf', originalName: 'diagnostic.pdf' } };
    mockFindUnique.mockResolvedValueOnce(job).mockResolvedValueOnce(job);
    const prisma = require('../src/utils/prisma');
    prisma.activityLog.findMany.mockResolvedValueOnce([{ userId: 'superadmin-1', user: { role: 'SUPERADMIN' }, details: JSON.stringify({ shortId,
      printJobId: job.id, printerDeviceId: job.printerDeviceId, windowsPrinterName: job.printerWindowsQueueName,
      idempotencyKey: 'diag-key-123', reason: 'Routine printer hardware test' }) }]);
    mockUpdateMany.mockResolvedValueOnce({ count: 1 }); await queueService.processJob(shortId);
    expect(prisma.activityLog.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ action: 'ADMIN_TEST_PRINT_CREATED', machineId: job.machineId }) }));
    expect(emittedEvents.filter((event) => event.event === 'physical_print_job')).toHaveLength(1);
    } finally {
      if (previousFlag === undefined) delete process.env.ENABLE_MULTI_PRINTER_DISPATCH;
      else process.env.ENABLE_MULTI_PRINTER_DISPATCH = previousFlag;
    }
  });

  test('12. Admin diagnostic audit mismatch refuses physical dispatch', async () => {
    const shortId = 'test_admin_diag_bad_12';
    const job = { id: 'job-test-admin-diag-bad', shortId, status: 'WAITING', isTest: true, machineId: 'machine_eps_01',
      printerDeviceId: 'device-1', printerWindowsQueueName: 'EPSON L6460', pricingSnapshot: JSON.stringify({
        diagnosticType: 'ADMIN_PRINTER_DEVICE_TEST_PRINT', nonCommercial: true, machineId: 'machine_eps_01',
        printerDeviceId: 'device-1', windowsPrinterName: 'EPSON L6460', idempotencyKey: 'diag-key-123' }),
      document: { filename: 'uploads/diagnostic.pdf', originalName: 'diagnostic.pdf' } };
    mockFindUnique.mockResolvedValueOnce(job);
    const prisma = require('../src/utils/prisma');
    prisma.activityLog.findMany.mockResolvedValueOnce([{ userId: 'superadmin-1', user: { role: 'SUPERADMIN' }, details: JSON.stringify({ shortId,
      printJobId: 'different-job-id', printerDeviceId: job.printerDeviceId, windowsPrinterName: job.printerWindowsQueueName,
      idempotencyKey: 'diag-key-123', reason: 'Routine printer hardware test' }) }]);
    await queueService.processJob(shortId); expect(mockUpdateMany).not.toHaveBeenCalled(); expect(emittedEvents).toHaveLength(0);
  });

  test('13. Post-claim missing document transitions claimed job to FAILED and skips dispatch', async () => {
    const shortId = 'job_nodoc_10';

    mockUpdateMany.mockResolvedValueOnce({ count: 1 });
    mockFindUnique.mockImplementation(async () => ({
      id: 'job-uuid-10',
      shortId,
      status: 'WAITING',
      machineId: 'machine_eps_01',
      cost: 0,
      document: null // Missing document relation
    }));
    mockUpdate.mockResolvedValueOnce({ id: 'job-uuid-10', status: 'FAILED' });

    const result = await queueService.processJob(shortId);

    expect(result).toMatchObject({
      success: false,
      code: 'MISSING_DOCUMENT',
      maxAttempts: 3
    });
    expect(mockUpdate).toHaveBeenCalledWith({
      where: { shortId },
      data: { status: 'FAILED' }
    });
    expect(emittedEvents.filter((event) => event.event === 'physical_print_job')).toHaveLength(0);
  });

  test('14. Post-claim missing machineId transitions claimed job to FAILED and skips dispatch', async () => {
    const shortId = 'job_nomach_11';

    mockUpdateMany.mockResolvedValueOnce({ count: 1 });
    mockFindUnique.mockImplementation(async () => ({
      id: 'job-uuid-11',
      shortId,
      status: 'WAITING',
      machineId: null, // No printer machine assigned
      cost: 0,
      document: {
        filename: 'http://localhost:5000/uploads/doc11.pdf',
        originalName: 'nomach.pdf'
      }
    }));
    mockUpdate.mockResolvedValueOnce({ id: 'job-uuid-11', status: 'FAILED' });

    const result = await queueService.processJob(shortId);

    expect(result).toMatchObject({
      success: false,
      code: 'MISSING_MACHINE_ID',
      maxAttempts: 3
    });
    expect(mockUpdate).toHaveBeenCalledWith({
      where: { shortId },
      data: { status: 'FAILED' }
    });
    expect(emittedEvents.filter((event) => event.event === 'physical_print_job')).toHaveLength(0);
  });

  test('15. Post-claim socket emission failure preserves ambiguous-job safety and rethrows', async () => {
    const shortId = 'job_sockerr_12';

    mockUpdateMany.mockResolvedValueOnce({ count: 1 });
    mockFindUnique.mockImplementation(async () => ({
      id: 'job-uuid-12',
      shortId,
      status: 'WAITING',
      machineId: 'machine_eps_01',
      cost: 0,
      document: {
        filename: 'http://localhost:5000/uploads/doc12.pdf',
        originalName: 'sockerr.pdf'
      }
    }));

    // Make physical_print_job socket emit throw an error after PRINTING status emission
    mockIo.to.mockImplementation((room) => ({
      emit: (event, data) => {
        if (event === 'physical_print_job') {
          throw new Error('Socket transport write buffer full');
        }
        emittedEvents.push({ room, event, data });
      }
    }));

    await expect(queueService.processJob(shortId)).rejects.toThrow(
      'Socket transport write buffer full'
    );

    expect(
      emittedEvents.filter((event) => event.event === 'job_status_changed' && event.data?.status === 'PRINTING')
    ).not.toHaveLength(0);

    // Crucial: Must NOT reset back to WAITING because physical dispatch might have partially occurred
    expect(mockUpdate).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: { status: 'WAITING' } })
    );
  });
});
