'use strict';

/**
 * Phase 3B: Post-Commit Socket.IO Guarantees for printJob.updateMany Transitions
 *
 * Verifies:
 * 1. SPOOLER transaction commit emits FAILED once per authorized room.
 * 2. SPOOLER transaction rollback emits zero FAILED events (no catch-block leak).
 * 3. Conditional updateMany count === 0 emits zero events across socket & queue/retry paths.
 * 4. WAITING -> PRINTING (queueService.processJob) emits only after commit.
 * 5. NOT_DISPATCHED reset (job_reconciliation_report) emits WAITING only after commit.
 * 6. Retry authorization (FAILED -> WAITING) & rollback (WAITING -> FAILED) emit only after commit.
 * 7. Physical completion (print_physical_success) emits COMPLETED only after commit (not on replay).
 * 8. Payloads strip secrets/relations and scope strictly to authorized rooms (no global io.emit or admins room).
 * 9. Zero duplicate events are emitted even when global.io === io alongside Prisma hooks.
 */

function createSpyIo() {
  const roomEvents = [];
  const globalEvents = [];
  const handlers = {};
  let connectionHandler = null;

  const io = {
    use: jest.fn(),
    on: jest.fn((event, handler) => {
      if (event === 'connection') connectionHandler = handler;
    }),
    emit: jest.fn((event, payload) => {
      globalEvents.push({ event, payload });
    }),
    to: jest.fn((room) => ({
      emit: jest.fn((event, payload) => {
        roomEvents.push({ room, event, payload });
      })
    })),
    roomEvents,
    globalEvents,
    connectPrinterSocket(machineId) {
      const socket = {
        id: `sock_${machineId}`,
        userType: 'printer',
        machineId,
        join: jest.fn(),
        emit: jest.fn(),
        on: jest.fn((ev, fn) => {
          handlers[ev] = fn;
        })
      };
      connectionHandler(socket);
      return { socket, handlers };
    }
  };

  return io;
}

function makeSensitiveJob(overrides = {}) {
  return {
    id: 'job-uuid-3b-1',
    shortId: 'JOB3B001',
    status: 'PRINTING',
    cost: 25,
    machineId: 'mach-3b-1',
    printerDeviceId: 'dev-3b-1',
    printerWindowsQueueName: 'EPSON L6460 Series',
    paymentId: 'pay-3b-1',
    paymentMode: 'CASHFREE_ONLINE',
    color: 'bw',
    duplex: 'single',
    copies: 1,
    pagesToPrint: 3,
    pageRangeType: 'all',
    customRange: null,
    paperSize: 'A4',
    paperType: 'plain',
    pricingSnapshot: JSON.stringify({ secretToken: 'SNAP_SECRET' }),
    encryptedKey: 'SENSITIVE_AES_KEY',
    iv: 'SENSITIVE_IV',
    isTest: false,
    printAttempts: 1,
    legacyAttemptsUnknown: false,
    reservedForRetry: false,
    createdAt: '2026-12-20T00:00:00.000Z',
    updatedAt: '2026-12-20T00:01:00.000Z',
    machine: {
      id: 'mach-3b-1',
      name: 'Shop Alpha',
      companyId: 'comp-alpha-1',
      machineKey: 'RAW_MACHINE_KEY_SECRET'
    },
    document: {
      id: 'doc-3b-1',
      originalName: 'invoice.pdf',
      filename: '/private/storage/secret-doc-uuid.pdf',
      pages: 3
    },
    printerDevice: {
      id: 'dev-3b-1',
      machineId: 'mach-3b-1',
      windowsPrinterName: 'EPSON L6460 Series',
      status: 'ACTIVE',
      approvedAt: new Date('2026-12-01T00:00:00.000Z')
    },
    payment: {
      id: 'pay-3b-1',
      status: 'SUCCESS',
      authorizedPrintAttempts: 1,
      legacyAttemptsUnknown: false,
      gatewayOrderId: 'SECRET_ORDER_ID'
    },
    ...overrides
  };
}

function assertCleanRoomsAndPayload(events, expectedStatus, expectedShortId = 'JOB3B001') {
  const rooms = events.map((e) => e.room);
  expect(rooms).toEqual([
    'machine_mach-3b-1',
    `job_${expectedShortId}`,
    'company_comp-alpha-1',
    'superadmins'
  ]);
  expect(rooms).not.toContain('admins');

  for (const entry of events) {
    expect(entry.event).toBe('job_status_changed');
    expect(entry.payload.status).toBe(expectedStatus);
    expect(entry.payload.shortId).toBe(expectedShortId);
    expect(entry.payload.encryptedKey).toBeUndefined();
    expect(entry.payload.iv).toBeUndefined();
    expect(entry.payload.pricingSnapshot).toBeUndefined();
    expect(entry.payload.payment).toBeUndefined();
    expect(entry.payload.document?.filename).toBeUndefined();
    expect(entry.payload.machine?.machineKey).toBeUndefined();

    const json = JSON.stringify(entry.payload);
    for (const secret of [
      'SENSITIVE_AES_KEY',
      'SENSITIVE_IV',
      'SNAP_SECRET',
      'RAW_MACHINE_KEY_SECRET',
      '/private/storage/secret-doc-uuid.pdf',
      'SECRET_ORDER_ID'
    ]) {
      expect(json).not.toContain(secret);
    }
  }
}

describe('Phase 3B: Post-Commit Socket.IO Guarantees for updateMany Transitions', () => {
  const originalGlobalIo = global.io;

  afterEach(() => {
    global.io = originalGlobalIo;
    delete process.env.ENABLE_MULTI_PRINTER_DISPATCH;
    jest.dontMock('../src/utils/prisma');
    jest.dontMock('../src/services/queueService');
    jest.dontMock('../src/services/redisClient');
    jest.dontMock('../src/modules/payments/payments.service');
    jest.dontMock('../src/services/cashSettlement.service');
    jest.resetModules();
    jest.clearAllMocks();
  });

  function setupSocketTestEnv({ txImpl, paymentOverrides } = {}) {
    jest.resetModules();
    const mockPrisma = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      $executeRawUnsafe: jest.fn().mockResolvedValue(1),
      machine: {
        findUnique: jest.fn().mockResolvedValue(null)
      },
      printJob: {
        findUnique: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
        updateMany: jest.fn(),
        update: jest.fn()
      },
      payment: {
        findUnique: jest.fn(),
        updateMany: jest.fn()
      },
      printHistory: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 'hist-1' })
      },
      reconciliationRecord: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 'rec-1' }),
        updateMany: jest.fn().mockResolvedValue({ count: 0 })
      },
      refund: {
        findFirst: jest.fn().mockResolvedValue(null)
      },
      printerDeviceDispatchLease: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 })
      },
      $transaction: jest.fn(async (cb) => {
        if (txImpl) return txImpl(mockPrisma, cb);
        return cb(mockPrisma);
      })
    };

    const mockQueueService = {
      MAX_PRINT_ATTEMPTS: 3,
      startPrintingProcess: jest.fn().mockResolvedValue({ success: true })
    };
    const mockPaymentsService = {
      refundPayment: jest.fn().mockResolvedValue({ status: 'REFUNDED' }),
      ...paymentOverrides
    };
    const mockCashSettlement = {
      isCashAtCounterPayment: jest.fn(() => false),
      recordManualCashSettlementReview: jest.fn()
    };

    jest.doMock('../src/utils/prisma', () => mockPrisma);
    jest.doMock('../src/services/queueService', () => mockQueueService);
    jest.doMock('../src/modules/payments/payments.service', () => mockPaymentsService);
    jest.doMock('../src/services/cashSettlement.service', () => mockCashSettlement);

    const setupSockets = require('../src/socket');
    const spyIo = createSpyIo();
    global.io = spyIo;
    setupSockets(spyIo);
    const { socket, handlers } = spyIo.connectPrinterSocket('mach-3b-1');

    return { spyIo, socket, handlers, mockPrisma, mockQueueService, mockPaymentsService };
  }

  test('1. SPOOLER transaction commit emits sanitized FAILED once per authorized room', async () => {
    const { spyIo, handlers, mockPrisma } = setupSocketTestEnv();
    const job = makeSensitiveJob({ status: 'PRINTING' });
    mockPrisma.printJob.findUnique.mockResolvedValue(job);
    mockPrisma.printJob.updateMany.mockResolvedValue({ count: 1 });

    await handlers.print_spooler_error({
      jobId: 'JOB3B001',
      printerDeviceId: 'dev-3b-1',
      windowsPrinterName: 'EPSON L6460 Series',
      error: 'Spooler access denied'
    });

    expect(spyIo.globalEvents).toHaveLength(0);
    const jobEvents = spyIo.roomEvents.filter((e) => e.event === 'job_status_changed');
    assertCleanRoomsAndPayload(jobEvents, 'FAILED');
    expect(jobEvents[0].payload.error).toBe('Spooler access denied');
  });

  test('2. SPOOLER transaction rollback emits ZERO FAILED events', async () => {
    const { spyIo, handlers, mockPrisma } = setupSocketTestEnv({
      txImpl: async (tx, cb) => {
        await cb(tx);
        throw new Error('DB commit failed during spooler failure');
      }
    });
    mockPrisma.printJob.findUnique.mockResolvedValue(makeSensitiveJob({ status: 'PRINTING' }));
    mockPrisma.printJob.updateMany.mockResolvedValue({ count: 1 });

    await handlers.print_spooler_error({
      jobId: 'JOB3B001',
      printerDeviceId: 'dev-3b-1',
      windowsPrinterName: 'EPSON L6460 Series',
      error: 'Spooler offline'
    });

    expect(spyIo.globalEvents).toHaveLength(0);
    expect(spyIo.roomEvents.filter((e) => e.event === 'job_status_changed')).toHaveLength(0);
  });

  test('3. Conditional updateMany count === 0 emits ZERO events across socket handlers', async () => {
    const { spyIo, handlers, mockPrisma, mockQueueService } = setupSocketTestEnv();
    mockPrisma.printJob.findUnique.mockResolvedValue(makeSensitiveJob({ status: 'PRINTING' }));
    mockPrisma.printJob.updateMany.mockResolvedValue({ count: 0 });

    await handlers.print_spooler_error({
      jobId: 'JOB3B001',
      printerDeviceId: 'dev-3b-1',
      windowsPrinterName: 'EPSON L6460 Series',
      error: 'Spooler error'
    });
    await handlers.print_physical_success({
      jobId: 'JOB3B001',
      printerDeviceId: 'dev-3b-1',
      windowsPrinterName: 'EPSON L6460 Series',
      completionEvidence: 'windows_printservice_event_307'
    });

    expect(spyIo.roomEvents).toHaveLength(0);
    expect(mockQueueService.startPrintingProcess).not.toHaveBeenCalled();
  });

  test('4 & 9. WAITING -> PRINTING (queueService.processJob) emits strictly post-commit and without duplicates', async () => {
    jest.resetModules();
    process.env.ENABLE_MULTI_PRINTER_DISPATCH = 'true';
    const spyIo = createSpyIo();
    global.io = spyIo;
    const job = makeSensitiveJob({ status: 'WAITING' });

    const mockPrisma = {
      $executeRawUnsafe: jest.fn().mockResolvedValue(1),
      printJob: {
        findUnique: jest.fn().mockResolvedValue(job),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        update: jest.fn()
      },
      payment: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue(job.payment)
      },
      refund: { findFirst: jest.fn().mockResolvedValue(null) },
      activityLog: { create: jest.fn().mockResolvedValue({ id: 'act-1' }) },
      $transaction: jest.fn(async (cb) => {
        // Confirm zero events before transaction commits
        expect(spyIo.roomEvents).toHaveLength(0);
        return cb(mockPrisma);
      })
    };

    jest.doMock('../src/utils/prisma', () => mockPrisma);
    jest.doMock('../src/services/redisClient', () => ({ connection: null }));

    const queueService = require('../src/services/queueService');
    queueService._setQueueForTesting(null, false, spyIo);

    // Case A: updateMany count === 0 (DISPATCH_CLAIM_FAILED) -> zero events
    mockPrisma.printJob.updateMany.mockResolvedValueOnce({ count: 0 });
    const failClaim = await queueService.processJob('JOB3B001');
    expect(failClaim).toMatchObject({ success: false, code: 'DISPATCH_CLAIM_FAILED' });
    expect(spyIo.roomEvents).toHaveLength(0);

    // Case B: commit succeeds -> PRINTING emits BEFORE physical_print_job (1 per room, zero duplicates)
    mockPrisma.printJob.updateMany.mockResolvedValueOnce({ count: 1 });
    const ok = await queueService.processJob('JOB3B001');
    expect(ok).toMatchObject({ success: true, shortId: 'JOB3B001' });

    expect(spyIo.globalEvents).toHaveLength(0);
    expect(spyIo.roomEvents.filter((e) => e.event === 'physical_print_job')).toHaveLength(1);
    const statusEvents = spyIo.roomEvents.filter((e) => e.event === 'job_status_changed');
    assertCleanRoomsAndPayload(statusEvents, 'PRINTING');
    const lastStatusIdx = spyIo.roomEvents.reduce((max, e, idx) => (e.event === 'job_status_changed' ? idx : max), -1);
    const firstPhysicalIdx = spyIo.roomEvents.findIndex((e) => e.event === 'physical_print_job');
    expect(lastStatusIdx).toBeGreaterThanOrEqual(0);
    expect(firstPhysicalIdx).toBeGreaterThan(lastStatusIdx);

    // Case C: Failed/rolled-back transaction -> emits neither job_status_changed nor physical_print_job
    spyIo.roomEvents.length = 0;
    mockPrisma.$transaction.mockImplementationOnce(async (cb) => {
      await cb(mockPrisma);
      throw new Error('Transaction commit aborted');
    });
    await expect(queueService.processJob('JOB3B001')).rejects.toThrow('Transaction commit aborted');
    expect(spyIo.roomEvents).toHaveLength(0);

    // Case D: physical_print_job failure after commit does not erase already-emitted PRINTING status
    spyIo.roomEvents.length = 0;
    mockPrisma.printJob.updateMany.mockResolvedValueOnce({ count: 1 });
    const defaultTo = spyIo.to.getMockImplementation();
    spyIo.to.mockImplementation((room) => ({
      emit: (event, payload) => {
        if (event === 'physical_print_job') {
          throw new Error('Socket dispatch failed mid-handoff');
        }
        spyIo.roomEvents.push({ room, event, payload });
      }
    }));
    await expect(queueService.processJob('JOB3B001')).rejects.toThrow('Socket dispatch failed mid-handoff');
    spyIo.to.mockImplementation(defaultTo);
    const preservedStatusEvents = spyIo.roomEvents.filter((e) => e.event === 'job_status_changed');
    assertCleanRoomsAndPayload(preservedStatusEvents, 'PRINTING');
    expect(mockPrisma.printJob.update).not.toHaveBeenCalled();
  });

  test('5. NOT_DISPATCHED reconciliation emits WAITING only after commit (rollback or count:0 emits nothing)', async () => {
    // Case A: Transaction rollback -> zero events & no startPrintingProcess
    const rollbackEnv = setupSocketTestEnv({
      txImpl: async (tx, cb) => {
        await cb(tx);
        throw new Error('Commit failed during NOT_DISPATCHED reset');
      }
    });
    rollbackEnv.socket.activeReconciliation = {
      requestId: 'req-1',
      jobIds: new Set(['JOB3B001']),
      createdAt: Date.now()
    };
    rollbackEnv.mockPrisma.printJob.findUnique.mockResolvedValue(makeSensitiveJob({ status: 'PRINTING' }));
    rollbackEnv.mockPrisma.printJob.updateMany.mockResolvedValue({ count: 1 });

    await rollbackEnv.handlers.job_reconciliation_report({
      requestId: 'req-1',
      jobId: 'JOB3B001',
      status: 'NOT_DISPATCHED',
      printerDeviceId: 'dev-3b-1',
      windowsPrinterName: 'EPSON L6460 Series'
    });
    expect(rollbackEnv.spyIo.roomEvents).toHaveLength(0);
    expect(rollbackEnv.mockQueueService.startPrintingProcess).not.toHaveBeenCalled();

    // Case B: Commit succeeds -> emits WAITING post-commit, then triggers dispatch
    const commitEnv = setupSocketTestEnv({
      txImpl: async (tx, cb) => {
        const res = await cb(tx);
        expect(commitEnv.spyIo.roomEvents).toHaveLength(0);
        return res;
      }
    });
    commitEnv.socket.activeReconciliation = {
      requestId: 'req-2',
      jobIds: new Set(['JOB3B001']),
      createdAt: Date.now()
    };
    commitEnv.mockPrisma.printJob.findUnique.mockResolvedValue(makeSensitiveJob({ status: 'PRINTING' }));
    commitEnv.mockPrisma.printJob.updateMany.mockResolvedValue({ count: 1 });

    await commitEnv.handlers.job_reconciliation_report({
      requestId: 'req-2',
      jobId: 'JOB3B001',
      status: 'NOT_DISPATCHED',
      printerDeviceId: 'dev-3b-1',
      windowsPrinterName: 'EPSON L6460 Series'
    });

    const events = commitEnv.spyIo.roomEvents.filter((e) => e.event === 'job_status_changed');
    assertCleanRoomsAndPayload(events, 'WAITING');
    expect(commitEnv.mockQueueService.startPrintingProcess).toHaveBeenCalledWith('JOB3B001', commitEnv.spyIo);
  });

  test('6. Retry authorization (FAILED -> WAITING) and rollback (WAITING -> FAILED) emit strictly post-commit', async () => {
    jest.resetModules();
    const spyIo = createSpyIo();
    global.io = spyIo;

    const failedJob = makeSensitiveJob({ status: 'FAILED', printAttempts: 1 });
    let txPhase = 0;
    const mockPrisma = {
      $executeRawUnsafe: jest.fn().mockResolvedValue(1),
      printJob: {
        findUnique: jest
          .fn()
          .mockResolvedValueOnce(failedJob)
          .mockResolvedValueOnce({ shortId: 'JOB3B001', status: 'FAILED', printAttempts: 1 }),
        findMany: jest.fn().mockResolvedValue([{ id: failedJob.id, printAttempts: 1 }]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 })
      },
      payment: {
        findUnique: jest.fn().mockResolvedValue(failedJob.payment),
        updateMany: jest.fn().mockResolvedValue({ count: 1 })
      },
      refund: { findFirst: jest.fn().mockResolvedValue(null) },
      user: { findUnique: jest.fn().mockResolvedValue({ id: 'super-1' }) },
      activityLog: { create: jest.fn().mockResolvedValue({ id: 'log-1' }) },
      printHistory: { create: jest.fn().mockResolvedValue({ id: 'hist-1' }) },
      $transaction: jest.fn(async (cb) => {
        txPhase += 1;
        // Must have zero new events before each transaction commits
        if (txPhase === 1) expect(spyIo.roomEvents).toHaveLength(0);
        if (txPhase === 2) expect(spyIo.roomEvents).toHaveLength(4);
        return cb(mockPrisma);
      })
    };

    const mockQueueService = {
      MAX_PRINT_ATTEMPTS: 3,
      startPrintingProcess: jest.fn().mockResolvedValue({
        success: false,
        code: 'AGENT_OFFLINE',
        message: 'Agent is offline'
      })
    };

    jest.doMock('../src/utils/prisma', () => mockPrisma);
    jest.doMock('../src/services/queueService', () => mockQueueService);

    const { dispatchOrRetryPrintJob } = require('../src/services/adminDispatchRetry.service');
    const result = await dispatchOrRetryPrintJob({
      body: { shortId: 'JOB3B001', reason: 'Printer paper refilled and verified ready' },
      user: { id: 'super-1', role: 'SUPERADMIN' },
      io: spyIo
    });

    expect(result.statusCode).toBe(400);
    expect(spyIo.globalEvents).toHaveLength(0);

    // 4 room emits for WAITING (authorize commit) + 4 room emits for FAILED (rollback commit)
    const waitingEvents = spyIo.roomEvents.slice(0, 4);
    const failedEvents = spyIo.roomEvents.slice(4, 8);
    assertCleanRoomsAndPayload(waitingEvents, 'WAITING');
    assertCleanRoomsAndPayload(failedEvents, 'FAILED');
    expect(spyIo.roomEvents).toHaveLength(8);
  });

  test('7 & 9. print_physical_success emits COMPLETED strictly after commit and ignores ALREADY_COMPLETED replay', async () => {
    const { spyIo, handlers, mockPrisma, socket } = setupSocketTestEnv({
      txImpl: async (tx, cb) => {
        const res = await cb(tx);
        expect(spyIo.roomEvents).toHaveLength(0);
        return res;
      }
    });
    const printingJob = makeSensitiveJob({ status: 'PRINTING' });
    mockPrisma.printJob.findUnique.mockResolvedValueOnce(printingJob);
    mockPrisma.printJob.updateMany.mockResolvedValueOnce({ count: 1 });

    await handlers.print_physical_success({
      jobId: 'JOB3B001',
      printerDeviceId: 'dev-3b-1',
      windowsPrinterName: 'EPSON L6460 Series',
      completionEvidence: 'windows_printservice_event_307'
    });

    expect(spyIo.globalEvents).toHaveLength(0);
    const events = spyIo.roomEvents.filter((e) => e.event === 'job_status_changed');
    assertCleanRoomsAndPayload(events, 'COMPLETED');
    expect(socket.emit).toHaveBeenCalledWith('ack_job_completed', { jobId: 'JOB3B001' });

    // Idempotent duplicate report on ALREADY_COMPLETED must not emit duplicate job_status_changed
    spyIo.roomEvents.length = 0;
    mockPrisma.printJob.findUnique.mockResolvedValueOnce(makeSensitiveJob({ status: 'COMPLETED' }));
    await handlers.print_physical_success({
      jobId: 'JOB3B001',
      printerDeviceId: 'dev-3b-1',
      windowsPrinterName: 'EPSON L6460 Series',
      completionEvidence: 'windows_printservice_event_307'
    });
    expect(spyIo.roomEvents).toHaveLength(0);
    expect(
      socket.emit.mock.calls.filter(([eventName]) => eventName === 'ack_job_completed')
    ).toHaveLength(2);
  });
});
