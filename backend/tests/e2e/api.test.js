const request = require('supertest');
const express = require('express');
const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();
const adminRoutes = require('../../src/modules/admin/admin.routes');
const authRoutes = require('../../src/modules/auth/auth.routes');
const { errorHandler } = require('../../src/middlewares/error');

const app = express();
app.use(express.json());

// Mock session/auth middlewares for the purpose of the admin route test.
jest.mock('../../src/middlewares/auth', () => ({
  protect: (req, res, next) => {
    req.user = { id: 1, role: 'SUPERADMIN' };
    next();
  },
  restrictTo: (...roles) => (req, res, next) => next(),
}));

app.use('/api/admin', adminRoutes);
app.use('/api/auth', authRoutes);
app.use(errorHandler);

describe('E2E API Tests', () => {
  let testMachine;

  beforeAll(async () => {
    // Use a synthetic active Machine in the test database. The route must
    // not create a customer session without a valid printer-owning Machine.
    testMachine = await prisma.machine.create({
      data: {
        machineKey: 'p1-api-test-' + require('crypto').randomUUID(),
        name: 'Synthetic P1 API Test Machine',
        status: 'ACTIVE'
      }
    });
  });

  afterAll(async () => {
    if (testMachine) {
      await prisma.session.deleteMany({
        where: { machineId: testMachine.id }
      });
      await prisma.machine.delete({
        where: { id: testMachine.id }
      });
    }
    await prisma.$disconnect();
  });

  it('GET /api/admin/stats should return stats for superadmin', async () => {
    const res = await request(app).get('/api/admin/stats');
    expect(res.statusCode).toEqual(200);
    expect(res.body.success || res.body.status === 'success').toBeTruthy();
    expect(res.body.data).toHaveProperty('totalCompanies');
    expect(res.body.data).toHaveProperty('totalMachines');
  });

  it('POST /api/auth/session/create requires an active machine and does not leak setup secrets', async () => {
    const res = await request(app)
      .post('/api/auth/session/create')
      .send({ machineId: testMachine.id });

    expect(res.statusCode).toEqual(200);
    expect(res.body.success).toBeTruthy();
    expect(res.body.sessionCode).toBeTruthy();
    expect(res.body.sessionToken).toBeTruthy();
    expect(res.body).not.toHaveProperty('tempMachineKeyForSetup');
  });
});
