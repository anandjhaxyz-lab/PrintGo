'use strict';

describe('Prisma Post-Commit Socket.IO job_status_changed Guarantees', () => {
  const originalGlobalIo = global.io;

  afterEach(() => {
    global.io = originalGlobalIo;
    jest.dontMock('@prisma/client');
    jest.resetModules();
    jest.clearAllMocks();
  });

  function setupPrismaHarness({
    onEngineRequest,
    onEngineTransaction,
    onEngineBatch
  } = {}) {
    jest.resetModules();

    const roomEvents = [];
    const globalEvents = [];
    const spyIo = {
      emit: jest.fn((event, payload) => {
        globalEvents.push({ event, payload });
      }),
      to: jest.fn((room) => ({
        emit: jest.fn((event, payload) => {
          roomEvents.push({ room, event, payload });
        })
      }))
    };
    global.io = spyIo;

    const ActualPrisma = jest.requireActual('@prisma/client');
    let txCounter = 0;

    jest.doMock('@prisma/client', () => ({
      PrismaClient: jest.fn().mockImplementation(() => {
        const client = new ActualPrisma.PrismaClient();
        client._engine = {
          transaction: jest.fn(async (op, headers, payload) => {
            if (onEngineTransaction) {
              return onEngineTransaction(op, headers, payload);
            }
            if (op === 'start') {
              txCounter += 1;
              return { id: `itx-${txCounter}` };
            }
            return {};
          }),
          request: jest.fn(async (req) => {
            if (onEngineRequest) {
              return onEngineRequest(req);
            }
            return {
              data: {
                updateOnePrintJob: {
                  id: 'job-tx-1',
                  shortId: 'TXJOB01',
                  status: 'WAITING',
                  machineId: 'mach-tx-1',
                  encryptedKey: 'SECRET_KEY',
                  iv: 'SECRET_IV',
                  machine: { id: 'mach-tx-1', name: 'Kiosk TX', companyId: 'comp-tx-1' }
                }
              }
            };
          }),
          requestBatch: jest.fn(async (reqs) => {
            if (onEngineBatch) {
              return onEngineBatch(reqs);
            }
            return reqs.map((_, idx) => ({
              data: {
                updateOnePrintJob: {
                  id: `job-batch-${idx + 1}`,
                  shortId: `BATCH0${idx + 1}`,
                  status: 'CANCELLED',
                  machineId: 'mach-tx-1',
                  encryptedKey: 'SECRET_BATCH_KEY',
                  iv: 'SECRET_BATCH_IV',
                  machine: { id: 'mach-tx-1', name: 'Kiosk TX', companyId: 'comp-tx-1' }
                }
              }
            }));
          })
        };
        return client;
      })
    }));

    const prisma = require('../src/utils/prisma');
    return { prisma, spyIo, roomEvents, globalEvents };
  }

  test('1. Non-transactional prisma.printJob.update emits sanitized room-scoped event immediately', async () => {
    const { prisma, spyIo, roomEvents } = setupPrismaHarness();

    await prisma.printJob.update({
      where: { id: 'job-tx-1' },
      data: { status: 'WAITING' }
    });

    expect(spyIo.emit).not.toHaveBeenCalled();
    expect(roomEvents.map((e) => e.room)).toEqual([
      'machine_mach-tx-1',
      'job_TXJOB01',
      'company_comp-tx-1',
      'superadmins'
    ]);
    expect(JSON.stringify(roomEvents)).not.toContain('SECRET_KEY');
    expect(JSON.stringify(roomEvents)).not.toContain('SECRET_IV');
  });

  test('2. Interactive $transaction buffers mid-tx updates and emits strictly AFTER COMMIT succeeds', async () => {
    const timeline = [];
    const { prisma, roomEvents } = setupPrismaHarness({
      onEngineTransaction: async (op) => {
        timeline.push(`engine:${op}`);
        return { id: 'itx-order' };
      }
    });

    let midTxRoomEventCount = -1;
    await prisma.$transaction(async (tx) => {
      timeline.push('tx:before-update');
      await tx.printJob.update({
        where: { id: 'job-tx-1' },
        data: { status: 'WAITING' }
      });
      midTxRoomEventCount = roomEvents.length;
      timeline.push(`tx:after-update(emitted=${midTxRoomEventCount})`);
    });

    expect(midTxRoomEventCount).toBe(0);
    expect(timeline).toEqual([
      'engine:start',
      'tx:before-update',
      'tx:after-update(emitted=0)',
      'engine:commit'
    ]);
    expect(roomEvents.map((e) => e.room)).toEqual([
      'machine_mach-tx-1',
      'job_TXJOB01',
      'company_comp-tx-1',
      'superadmins'
    ]);
  });

  test('3. Interactive $transaction callback error triggers rollback and emits ZERO events', async () => {
    const { prisma, spyIo, roomEvents } = setupPrismaHarness();

    await expect(
      prisma.$transaction(async (tx) => {
        await tx.printJob.update({
          where: { id: 'job-tx-1' },
          data: { status: 'COMPLETED' }
        });
        throw new Error('AUDIT_LOG_WRITE_FAILED');
      })
    ).rejects.toThrow('AUDIT_LOG_WRITE_FAILED');

    expect(spyIo.emit).not.toHaveBeenCalled();
    expect(roomEvents).toHaveLength(0);
  });

  test('4. Interactive $transaction commit failure emits ZERO events even when callback succeeded', async () => {
    const { prisma, spyIo, roomEvents } = setupPrismaHarness({
      onEngineTransaction: async (op) => {
        if (op === 'commit') throw new Error('SERIALIZATION_COMMIT_CONFLICT');
        return { id: 'itx-commit-fail' };
      }
    });

    await expect(
      prisma.$transaction(async (tx) => {
        await tx.printJob.update({
          where: { id: 'job-tx-1' },
          data: { status: 'WAITING' }
        });
      })
    ).rejects.toThrow('SERIALIZATION_COMMIT_CONFLICT');

    expect(spyIo.emit).not.toHaveBeenCalled();
    expect(roomEvents).toHaveLength(0);
  });

  test('5. Batch $transaction([...]) emits post-commit on success and emits ZERO events on failure', async () => {
    let failBatch = false;
    const { prisma, roomEvents } = setupPrismaHarness({
      onEngineRequest: async () => {
        if (failBatch) throw new Error('BATCH_ROLLBACK_ERROR');
        return {
          data: {
            updateOnePrintJob: {
              id: 'job-batch-1',
              shortId: 'BATCH01',
              status: 'CANCELLED',
              machineId: 'mach-tx-1',
              encryptedKey: 'SECRET_KEY',
              machine: { id: 'mach-tx-1', name: 'Kiosk TX', companyId: 'comp-tx-1' }
            }
          }
        };
      }
    });

    await prisma.$transaction([
      prisma.printJob.update({ where: { id: 'job-batch-1' }, data: { status: 'CANCELLED' } })
    ]);
    expect(roomEvents.map((e) => e.room)).toEqual([
      'machine_mach-tx-1',
      'job_BATCH01',
      'company_comp-tx-1',
      'superadmins'
    ]);

    roomEvents.length = 0;
    failBatch = true;
    await expect(
      prisma.$transaction([
        prisma.printJob.update({ where: { id: 'job-batch-1' }, data: { status: 'CANCELLED' } })
      ])
    ).rejects.toThrow('BATCH_ROLLBACK_ERROR');
    expect(roomEvents).toHaveLength(0);
  });

  test('6. Concurrent overlapping transactions isolate AsyncLocalStorage stores (rollback in A never drops commit in B)', async () => {
    const { prisma, roomEvents } = setupPrismaHarness({
      onEngineRequest: async (req) => {
        const whereId = req?.args?.where?.id;
        return {
          data: {
            updateOnePrintJob: {
              id: whereId,
              shortId: whereId === 'job-A' ? 'JOBA01' : 'JOBB01',
              status: 'WAITING',
              machineId: 'mach-concurrent',
              machine: { id: 'mach-concurrent', companyId: 'comp-concurrent' }
            }
          }
        };
      }
    });

    const txA = prisma.$transaction(async (tx) => {
      await tx.printJob.update({ where: { id: 'job-A' }, data: { status: 'WAITING' } });
      await new Promise((r) => setTimeout(r, 25));
      throw new Error('TX_A_ROLLBACK');
    });

    const txB = prisma.$transaction(async (tx) => {
      await new Promise((r) => setTimeout(r, 10));
      await tx.printJob.update({ where: { id: 'job-B' }, data: { status: 'WAITING' } });
      return 'txB_ok';
    });

    const [resA, resB] = await Promise.allSettled([txA, txB]);
    expect(resA.status).toBe('rejected');
    expect(resB.status).toBe('fulfilled');

    const jobShorts = roomEvents.map((e) => e.payload.shortId);
    expect(jobShorts).not.toContain('JOBA01');
    expect(roomEvents.map((e) => e.room)).toEqual([
      'machine_mach-concurrent',
      'job_JOBB01',
      'company_comp-concurrent',
      'superadmins'
    ]);
  });

  test('7. Two updates to the same job inside one committed transaction deduplicate and preserve machine metadata', async () => {
    let callIdx = 0;
    const { prisma, roomEvents } = setupPrismaHarness({
      onEngineRequest: async () => {
        callIdx += 1;
        if (callIdx === 1) {
          return {
            data: {
              updateOnePrintJob: {
                id: 'job-dup-1',
                shortId: 'DUPTX01',
                status: 'WAITING',
                machineId: 'mach-dup',
                machine: { id: 'mach-dup', name: 'Kiosk Dup', companyId: 'comp-dup' }
              }
            }
          };
        }
        return {
          data: {
            updateOnePrintJob: {
              id: 'job-dup-1',
              shortId: 'DUPTX01',
              status: 'PRINTING',
              machineId: 'mach-dup'
            }
          }
        };
      }
    });

    await prisma.$transaction(async (tx) => {
      await tx.printJob.update({ where: { id: 'job-dup-1' }, data: { status: 'WAITING' } });
      await tx.printJob.update({ where: { id: 'job-dup-1' }, data: { status: 'PRINTING' } });
    });

    expect(roomEvents.map((e) => e.room)).toEqual([
      'machine_mach-dup',
      'job_DUPTX01',
      'company_comp-dup',
      'superadmins'
    ]);
    for (const ev of roomEvents) {
      expect(ev.payload.status).toBe('PRINTING');
      expect(ev.payload.machine).toEqual({
        id: 'mach-dup',
        name: 'Kiosk Dup',
        companyId: 'comp-dup'
      });
    }
  });

  test('8. Post-commit Socket.IO emit failure never rejects an already-committed transaction', async () => {
    const { prisma, spyIo } = setupPrismaHarness();
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    spyIo.to.mockImplementation(() => {
      throw new Error('SOCKET_ADAPTER_DOWN');
    });

    const result = await prisma.$transaction(async (tx) => {
      return tx.printJob.update({
        where: { id: 'job-tx-1' },
        data: { status: 'WAITING' }
      });
    });

    expect(result.shortId).toBe('TXJOB01');
    expect(errSpy).toHaveBeenCalledWith(
      'Post-commit Socket.IO job_status_changed emit failed:',
      'SOCKET_ADAPTER_DOWN'
    );
    errSpy.mockRestore();
  });

  test('9. jest.spyOn(prisma, "$transaction") works and restores post-commit wrapper cleanly', async () => {
    const { prisma, roomEvents } = setupPrismaHarness();
    const originalRef = prisma.$transaction;

    const spy = jest.spyOn(prisma, '$transaction').mockImplementation(async (cb) => cb(prisma));
    await prisma.$transaction(async (tx) => tx.printJob.update({ where: { id: 'job-tx-1' }, data: { status: 'WAITING' } }));
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();

    expect(prisma.$transaction).toBe(originalRef);
    roomEvents.length = 0;

    await expect(
      prisma.$transaction(async (tx) => {
        await tx.printJob.update({ where: { id: 'job-tx-1' }, data: { status: 'FAILED' } });
        throw new Error('RESTORED_ROLLBACK');
      })
    ).rejects.toThrow('RESTORED_ROLLBACK');
    expect(roomEvents).toHaveLength(0);
  });
});
