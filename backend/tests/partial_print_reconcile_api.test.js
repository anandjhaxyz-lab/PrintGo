const request = require('supertest');
const express = require('express');

let mockCurrentUser = { id: 'admin-01', role: 'SUPERADMIN' };
const mockPrisma = { printJob: { findUnique: jest.fn() } };
const mockJobsService = { resolveAmbiguousJob: jest.fn() };

jest.mock('../src/middlewares/auth', () => ({
  protect: (req, res, next) => { req.user = mockCurrentUser; next(); },
  restrictTo: (...roles) => (req, res, next) => roles.includes(req.user?.role)
    ? next() : res.status(403).json({ success: false })
}));
jest.mock('../src/middlewares/readOnlyGuard', () => ({ readOnlyGuard: (req, res, next) => next() }));
jest.mock('../src/utils/prisma', () => mockPrisma);
jest.mock('../src/modules/jobs/jobs.service', () => mockJobsService);

const app = express();
app.use(express.json());
app.use('/api/admin', require('../src/modules/admin/admin.routes'));

describe('Partial print reconciliation API contract', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockCurrentUser = { id: 'admin-01', role: 'SUPERADMIN' };
  });

  it('requires explicit unknown pages and passes a non-dispatching audit outcome to the service', async () => {
    const job = {
      id: 'job-01', shortId: 'partial1', status: 'PRINTING',
      machineId: 'machine-01', cost: 10, pagesToPrint: 104,
      copies: 1, color: false, duplex: false, paperSize: 'A4',
      paymentMode: 'ONLINE', machine: { id: 'machine-01', companyId: 'company-01', name: 'Kiosk' }
    };
    mockPrisma.printJob.findUnique.mockResolvedValue(job);
    mockJobsService.resolveAmbiguousJob.mockResolvedValue({
      ...job, status: 'CANCELLED_AFTER_PARTIAL_PRINT'
    });

    const res = await request(app).post('/api/admin/reconcile-job').send({
      shortId: 'partial1',
      outcome: 'CANCELLED_AFTER_PARTIAL_PRINT',
      reason: 'Operator cancelled after partial output; exact page count unknown.',
      pagesPrinted: null,
      pagesPrintedUnknown: true
    });

    expect(res.status).toBe(200);
    expect(res.body.job.status).toBe('CANCELLED_AFTER_PARTIAL_PRINT');
    expect(mockJobsService.resolveAmbiguousJob).toHaveBeenCalledWith(
      'partial1',
      expect.objectContaining({
        outcome: 'CANCELLED_AFTER_PARTIAL_PRINT',
        pagesPrinted: null,
        pagesPrintedUnknown: true,
        physicalConfirmation: false,
        spoolerEmptyOnly: false
      }),
      expect.objectContaining({ id: 'admin-01', role: 'SUPERADMIN' })
    );
  });

  it('rejects guessed or omitted printed-page count before looking up the job', async () => {
    const res = await request(app).post('/api/admin/reconcile-job').send({
      shortId: 'partial1',
      outcome: 'CANCELLED_AFTER_PARTIAL_PRINT',
      reason: 'Operator cancelled after partial output.'
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/pagesPrintedUnknown: true/i);
    expect(mockPrisma.printJob.findUnique).not.toHaveBeenCalled();
    expect(mockJobsService.resolveAmbiguousJob).not.toHaveBeenCalled();
  });
});
