const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'pr56-integration-test-secret';

const mockPrisma = {
  user: { findUnique: jest.fn() }
};
jest.mock('../src/utils/prisma', () => mockPrisma);

const mockRecordAttestation = jest.fn();
jest.mock('../src/services/lateCashReturnAttestation.service', () => ({
  recordLateCashReturnAttestation: (...args) => mockRecordAttestation(...args)
}));

const adminRoutes = require('../src/modules/admin/admin.routes');

const signToken = (user) => jwt.sign(
  { id: user.id, role: user.role },
  process.env.JWT_SECRET,
  { expiresIn: '1h' }
);

const buildApp = () => {
  const app = express();
  app.use(express.json());
  app.use('/api/admin', adminRoutes);
  app.use((err, _req, res, _next) => res.status(err.statusCode || 500).json({
    success: false,
    error: err.message
  }));
  return app;
};

describe('PR #56 combined admin route integration', () => {
  const previousReadOnly = process.env.ADMIN_READ_ONLY;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.ADMIN_READ_ONLY = 'false';
    mockRecordAttestation.mockResolvedValue({
      action: 'CASH_RETURN_LATE_ATTESTATION_RECORDED',
      jobShortId: 'e55f09cc',
      amount: 2,
      currency: 'INR',
      activityLogId: 'activity-1'
    });
  });

  afterAll(() => {
    if (previousReadOnly === undefined) delete process.env.ADMIN_READ_ONLY;
    else process.env.ADMIN_READ_ONLY = previousReadOnly;
  });

  test('routes a Superadmin attestation request to the supplemental service', async () => {
    const user = { id: 'super-1', role: 'SUPERADMIN' };
    mockPrisma.user.findUnique.mockResolvedValue(user);
    const body = {
      confirmationShortId: 'e55f09cc',
      reason: 'Historical cash return reviewed and confirmed by operator.'
    };
    const response = await request(buildApp())
      .post('/api/admin/jobs/e55f09cc/late-cash-return-attestation')
      .set('Authorization', `Bearer ${signToken(user)}`)
      .send(body);

    expect(response.status).toBe(201);
    expect(mockRecordAttestation).toHaveBeenCalledWith({
      shortId: 'e55f09cc',
      confirmationShortId: body.confirmationShortId,
      reason: body.reason,
      user
    });
    expect(response.body.data.activityLogId).toBe('activity-1');
  });

  test('rejects non-Superadmin attestation requests before calling the service', async () => {
    const user = { id: 'staff-1', role: 'STAFF' };
    mockPrisma.user.findUnique.mockResolvedValue(user);
    const response = await request(buildApp())
      .post('/api/admin/jobs/e55f09cc/late-cash-return-attestation')
      .set('Authorization', `Bearer ${signToken(user)}`)
      .send({ confirmationShortId: 'e55f09cc', reason: 'Reviewed historical cash return.' });

    expect(response.status).toBe(403);
    expect(mockRecordAttestation).not.toHaveBeenCalled();
  });

  test('global read-only mode blocks attestation route without bypass', async () => {
    process.env.ADMIN_READ_ONLY = 'true';
    const user = { id: 'super-1', role: 'SUPERADMIN' };
    mockPrisma.user.findUnique.mockResolvedValue(user);
    const response = await request(buildApp())
      .post('/api/admin/jobs/e55f09cc/late-cash-return-attestation')
      .set('Authorization', `Bearer ${signToken(user)}`)
      .send({ confirmationShortId: 'e55f09cc', reason: 'Reviewed historical cash return.' });

    expect(response.status).toBe(403);
    expect(response.body.error).toMatch(/Read-Only Monitoring Mode/);
    expect(mockRecordAttestation).not.toHaveBeenCalled();
  });
});
