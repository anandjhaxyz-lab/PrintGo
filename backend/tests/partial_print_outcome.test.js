const jobsService = require('../src/modules/jobs/jobs.service');
const prisma = require('../src/utils/prisma');

jest.mock('../src/utils/prisma', () => ({
  printJob: { findUnique: jest.fn() },
  $transaction: jest.fn()
}));

describe('CANCELLED_AFTER_PARTIAL_PRINT audit outcome', () => {
  const user = { id: 'admin-01', role: 'SUPERADMIN' };
  const job = {
    id: 'job-partial-01', shortId: 'partial01', status: 'PRINTING',
    machineId: 'machine-01', printerDeviceId: 'printer-01',
    machine: { id: 'machine-01', companyId: 'company-01' }
  };

  beforeEach(() => jest.clearAllMocks());

  it('records an unknown page count and audited partial cancellation without dispatching', async () => {
    prisma.printJob.findUnique.mockResolvedValue(job);
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([{ id: job.id }]),
      printJob: {
        findUnique: jest.fn().mockResolvedValue(job),
        update: jest.fn().mockResolvedValue({ ...job, status: 'CANCELLED_AFTER_PARTIAL_PRINT' })
      },
      printHistory: { create: jest.fn().mockResolvedValue({ id: 'history-01' }) },
      activityLog: { create: jest.fn().mockResolvedValue({ id: 'activity-01' }) }
    };
    prisma.$transaction.mockImplementation(async (callback) => callback(tx));

    const result = await jobsService.resolveAmbiguousJob('partial01', {
      outcome: 'CANCELLED_AFTER_PARTIAL_PRINT',
      reason: 'Operator cancelled after some pages printed; count not verified.',
      pagesPrinted: null,
      pagesPrintedUnknown: true
    }, user);

    expect(result.status).toBe('CANCELLED_AFTER_PARTIAL_PRINT');
    expect(tx.printJob.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: job.id },
      data: { status: 'CANCELLED_AFTER_PARTIAL_PRINT' }
    }));
    expect(tx.printHistory.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        printJobId: job.id,
        success: false,
        pagesPrinted: null,
        pagesPrintedUnknown: true,
        errorDetails: expect.stringContaining('Printed page count: UNKNOWN')
      })
    });
    const activity = tx.activityLog.create.mock.calls[0][0].data.details;
    expect(JSON.parse(activity)).toEqual(expect.objectContaining({
      newStatus: 'CANCELLED_AFTER_PARTIAL_PRINT',
      pagesPrinted: null,
      pagesPrintedUnknown: true,
      physicalConfirmation: false
    }));
    expect(tx.printJob.update).toHaveBeenCalledTimes(1);
  });

  it('rejects partial cancellation unless the printed page count is explicitly unknown', async () => {
    prisma.printJob.findUnique.mockResolvedValue(job);
    await expect(jobsService.resolveAmbiguousJob('partial01', {
      outcome: 'CANCELLED_AFTER_PARTIAL_PRINT',
      reason: 'Operator cancelled after partial print.'
    }, user)).rejects.toThrow(/unknown printed-page count/i);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});
