const { PrismaClient } = require('@prisma/client');
const { AsyncLocalStorage } = require('async_hooks');
const { emitJobStatusChanged } = require('./jobSocketEvents');

const transactionEventStorage = new AsyncLocalStorage();
const basePrisma = new PrismaClient();

function recordOrEmitJobUpdate(result) {
  if (!result || typeof result !== 'object') return;

  const txStore = transactionEventStorage.getStore();
  if (txStore) {
    const key = result.id || result.shortId || Symbol();
    const prev = txStore.pendingJobUpdates.get(key);
    txStore.pendingJobUpdates.set(
      key,
      prev
        ? {
            ...prev,
            ...result,
            machine: result.machine ?? prev.machine,
            document: result.document ?? prev.document
          }
        : result
    );
    return;
  }

  if (global.io) {
    try {
      emitJobStatusChanged(global.io, result);
    } catch (emitError) {
      console.error('Socket.IO job_status_changed emit failed:', emitError.message);
    }
  }
}

const extendedPrisma = basePrisma.$extends({
  query: {
    printJob: {
      async update({ model, operation, args, query }) {
        const result = await query(args);
        recordOrEmitJobUpdate(result);
        return result;
      }
    }
  }
});

const originalTransaction = typeof extendedPrisma?.$transaction === 'function'
  ? extendedPrisma.$transaction.bind(extendedPrisma)
  : null;

const postCommitTransaction = originalTransaction
  ? async function postCommitTransaction(arg, options) {
      const txStore = { pendingJobUpdates: new Map() };
      const txResult = await transactionEventStorage.run(txStore, () =>
        originalTransaction(arg, options)
      );

      if (global.io && txStore.pendingJobUpdates.size > 0) {
        for (const jobResult of txStore.pendingJobUpdates.values()) {
          try {
            emitJobStatusChanged(global.io, jobResult);
          } catch (emitError) {
            console.error('Post-commit Socket.IO job_status_changed emit failed:', emitError.message);
          }
        }
      }

      return txResult;
    }
  : null;

if (postCommitTransaction) {
  // Attach directly as a writable/configurable property so jest.spyOn(prisma, '$transaction')
  // and native Prisma delegates work without an extra Proxy wrapper.
  Object.defineProperty(extendedPrisma, '$transaction', {
    value: postCommitTransaction,
    writable: true,
    configurable: true,
    enumerable: false
  });
}

module.exports = extendedPrisma;
