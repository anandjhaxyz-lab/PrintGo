jest.mock('../src/utils/logger', () => ({ info: jest.fn(), error: jest.fn(), warn: jest.fn() }));
jest.mock('../src/services/cashfreeGateway.adapter', () => ({}));
jest.mock('../src/services/invoice.service', () => ({ issueCreditNoteForInvoice: jest.fn() }));
jest.mock('../src/config/cashfree.config', () => ({ redactSensitiveData: (value) => value }));

jest.mock('../src/utils/prisma', () => ({
  $transaction: jest.fn(),
  reconciliationRecord: {
    findUnique: jest.fn(),
    updateMany: jest.fn()
  },
  activityLog: { create: jest.fn() }
}));

const prisma = require('../src/utils/prisma');
const { resolveDiscrepancy } = require('../src/services/reconciliation.service');

describe('resolveDiscrepancy audit atomicity', () => {
  let tx;
  const openRecord = { id: 'recon-1', discrepancyType: 'MISSING_TRANSACTION', resolved: false };
  const resolvedRecord = {
    ...openRecord,
    resolved: true,
    resolvedBy: 'user-1',
    resolutionNotes: 'Verified and corrected'
  };

  beforeEach(() => {
    jest.clearAllMocks();
    tx = {
      reconciliationRecord: {
        findUnique: jest.fn()
          .mockResolvedValueOnce(openRecord)
          .mockResolvedValueOnce(resolvedRecord),
        updateMany: jest.fn().mockResolvedValue({ count: 1 })
      },
      activityLog: {
        create: jest.fn().mockResolvedValue({ id: 'activity-1' })
      }
    };
    prisma.$transaction.mockImplementation(async (callback) => callback(tx));
  });

  test('resolves record and writes its audit entry in the same transaction', async () => {
    const result = await resolveDiscrepancy('recon-1', {
      resolutionNotes: 'Verified and corrected',
      user: { id: 'user-1' }
    });

    expect(result).toEqual(resolvedRecord);
    expect(tx.reconciliationRecord.updateMany).toHaveBeenCalledWith({
      where: { id: 'recon-1', resolved: false },
      data: expect.objectContaining({
        resolved: true,
        resolvedBy: 'user-1',
        resolutionNotes: 'Verified and corrected'
      })
    });
    expect(tx.activityLog.create).toHaveBeenCalledWith({
      data: {
        userId: 'user-1',
        action: 'RECONCILIATION_RESOLVED',
        details: 'Resolved reconciliation discrepancy recon-1 (MISSING_TRANSACTION): Verified and corrected'
      }
    });
  });

  test('does not write a fake ADMIN foreign key when no user is supplied', async () => {
    await resolveDiscrepancy('recon-1', { resolutionNotes: 'Verified and corrected' });

    expect(tx.activityLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ userId: null })
    });
  });

  test('propagates audit failure so the transaction rolls back the resolution', async () => {
    tx.activityLog.create.mockRejectedValueOnce(new Error('audit database unavailable'));

    await expect(resolveDiscrepancy('recon-1', {
      resolutionNotes: 'Verified and corrected',
      user: { id: 'user-1' }
    })).rejects.toThrow('audit database unavailable');

    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(tx.reconciliationRecord.updateMany).toHaveBeenCalledTimes(1);
  });

  test('rejects a concurrent resolution when conditional update affects no row', async () => {
    tx.reconciliationRecord.updateMany.mockResolvedValueOnce({ count: 0 });

    await expect(resolveDiscrepancy('recon-1', {
      resolutionNotes: 'Verified and corrected',
      user: { id: 'user-1' }
    })).rejects.toThrow('already resolved');

    expect(tx.activityLog.create).not.toHaveBeenCalled();
  });

  test('rejects a record that is already resolved', async () => {
    tx.reconciliationRecord.findUnique.mockReset().mockResolvedValueOnce({
      ...openRecord,
      resolved: true
    });

    await expect(resolveDiscrepancy('recon-1', {
      resolutionNotes: 'Verified and corrected',
      user: { id: 'user-1' }
    })).rejects.toThrow('already resolved');

    expect(tx.reconciliationRecord.updateMany).not.toHaveBeenCalled();
    expect(tx.activityLog.create).not.toHaveBeenCalled();
  });
});
