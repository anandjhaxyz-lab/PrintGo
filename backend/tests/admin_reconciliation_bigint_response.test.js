const request = require('supertest');
const express = require('express');

const mockResolveDiscrepancy = jest.fn();

jest.mock('../src/utils/prisma', () => ({}));
jest.mock('../src/modules/machines/machines.service', () => ({
  computeIsOnline: jest.fn()
}));
jest.mock('../src/services/printerAvailability.service', () => ({
  computePrinterAvailability: jest.fn()
}));
jest.mock('../src/services/reconciliation.service', () => ({
  resolveDiscrepancy: (...args) => mockResolveDiscrepancy(...args)
}));

const adminController = require('../src/modules/admin/admin.controller');

describe('Admin reconciliation resolution BigInt response serialization', () => {
  const app = express();
  app.use(express.json());
  app.post('/api/admin/reconciliation/:id/resolve', (req, res, next) => {
    req.user = { id: 'superadmin-test', role: 'SUPERADMIN' };
    req.body = { resolutionNotes: 'Verified reconciliation evidence' };
    adminController.resolveReconciliation(req, res, next);
  });
  app.use((error, req, res, next) => {
    res.status(500).json({ success: false, message: error.message });
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('returns resolved record with BigInt fields serialized as decimal strings', async () => {
    mockResolveDiscrepancy.mockResolvedValueOnce({
      id: 'recon-123',
      resolved: true,
      amountMinor: 9007199254740993n
    });

    const response = await request(app)
      .post('/api/admin/reconciliation/recon-123/resolve')
      .send({});

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      success: true,
      record: {
        id: 'recon-123',
        resolved: true,
        amountMinor: '9007199254740993'
      }
    });
    expect(mockResolveDiscrepancy).toHaveBeenCalledWith('recon-123', {
      resolutionNotes: 'Verified reconciliation evidence',
      user: { id: 'superadmin-test', role: 'SUPERADMIN' }
    });
  });
});
