const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-machine-key-hardening';
process.env.MACHINE_KEY = '';

const mockPrisma = {
  user: {
    findUnique: jest.fn()
  },
  machine: {
    findUnique: jest.fn(),
    update: jest.fn()
  },
  activityLog: {
    create: jest.fn()
  },
  $queryRaw: jest.fn(async () => [{ id: 'd010496f-f176-41fe-9c98-efd2213a4a0e' }]),
  $transaction: jest.fn(async (fn) => fn(mockPrisma))
};

jest.mock('../src/utils/prisma', () => mockPrisma);

const { protectMachine } = require('../src/middlewares/auth');
const { fileAuth } = require('../src/middlewares/fileAuth');
const setupSocket = require('../src/socket');
const machinesService = require('../src/modules/machines/machines.service');
const machinesRoutes = require('../src/modules/machines/machines.routes');
const { errorHandler } = require('../src/middlewares/error');

const MACHINE_ID = 'd010496f-f176-41fe-9c98-efd2213a4a0e';

function signAdminToken(user) {
  return jwt.sign({ id: user.id, role: user.role }, process.env.JWT_SECRET, { expiresIn: '1h' });
}

describe('Machine Key & Agent Authentication Hardening', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.ADMIN_READ_ONLY;
  });

  describe('protectMachine HTTP middleware', () => {
    test('rejects SUSPENDED machine with 401', async () => {
      mockPrisma.machine.findUnique.mockResolvedValueOnce({
        id: MACHINE_ID,
        status: 'SUSPENDED',
        installationKeyStatus: 'ACTIVE'
      });
      const req = { headers: { 'x-machine-key': 'old-key' } };
      const next = jest.fn();
      await protectMachine(req, {}, next);
      expect(next).toHaveBeenCalledTimes(1);
      const err = next.mock.calls[0][0];
      expect(err.statusCode).toBe(401);
      expect(err.message).toMatch(/suspended/i);
    });

    test('rejects machine with installationKeyStatus=REVOKED or REPLACED with 401', async () => {
      for (const keyStatus of ['REVOKED', 'REPLACED']) {
        mockPrisma.machine.findUnique.mockResolvedValueOnce({
          id: MACHINE_ID,
          status: 'ACTIVE',
          installationKeyStatus: keyStatus
        });
        const req = { headers: { 'x-machine-key': `${keyStatus.toLowerCase()}-key` } };
        const next = jest.fn();
        await protectMachine(req, {}, next);
        expect(next).toHaveBeenCalledTimes(1);
        const err = next.mock.calls[0][0];
        expect(err.statusCode).toBe(401);
        expect(err.message.toLowerCase()).toContain(keyStatus.toLowerCase());
      }
    });

    test('allows INACTIVE and ACTIVE machines when not revoked', async () => {
      for (const status of ['INACTIVE', 'ACTIVE']) {
        mockPrisma.machine.findUnique.mockResolvedValueOnce({
          id: MACHINE_ID,
          status,
          installationKeyStatus: null
        });
        const req = { headers: { 'x-machine-key': 'valid-key' } };
        const next = jest.fn();
        await protectMachine(req, {}, next);
        expect(next).toHaveBeenCalledWith();
        expect(req.machine.id).toBe(MACHINE_ID);
      }
    });
  });

  describe('Socket.IO machine authentication middleware', () => {
    function captureSocketAuthMiddleware() {
      let authMw;
      const fakeIo = {
        use: jest.fn((fn) => { authMw = fn; }),
        on: jest.fn(),
        to: jest.fn(() => ({ emit: jest.fn() })),
        in: jest.fn(() => ({ disconnectSockets: jest.fn() }))
      };
      setupSocket(fakeIo, mockPrisma);
      return authMw;
    }

    test('rejects SUSPENDED and installationKeyStatus=REVOKED or REPLACED sockets', async () => {
      const authMw = captureSocketAuthMiddleware();

      mockPrisma.machine.findUnique.mockResolvedValueOnce({
        id: MACHINE_ID,
        name: 'Main Shop Printer',
        companyId: 'comp-1',
        status: 'SUSPENDED',
        installationKeyStatus: 'ACTIVE'
      });
      const nextSuspended = jest.fn();
      await authMw({ handshake: { auth: { machineKey: 'k1' } } }, nextSuspended);
      expect(nextSuspended.mock.calls[0][0]).toBeInstanceOf(Error);
      expect(nextSuspended.mock.calls[0][0].message).toMatch(/suspended/i);

      for (const keyStatus of ['REVOKED', 'REPLACED']) {
        mockPrisma.machine.findUnique.mockResolvedValueOnce({
          id: MACHINE_ID,
          name: 'Main Shop Printer',
          companyId: 'comp-1',
          status: 'ACTIVE',
          installationKeyStatus: keyStatus
        });
        const nextBlocked = jest.fn();
        await authMw({ handshake: { auth: { machineKey: `k-${keyStatus}` } } }, nextBlocked);
        expect(nextBlocked.mock.calls[0][0]).toBeInstanceOf(Error);
        expect(nextBlocked.mock.calls[0][0].message.toLowerCase()).toContain(keyStatus.toLowerCase());
      }
    });

    test('allows INACTIVE and ACTIVE machines when not revoked', async () => {
      const authMw = captureSocketAuthMiddleware();
      for (const status of ['INACTIVE', 'ACTIVE']) {
        mockPrisma.machine.findUnique.mockResolvedValueOnce({
          id: MACHINE_ID,
          name: 'Main Shop Printer',
          companyId: 'comp-1',
          status,
          installationKeyStatus: 'ACTIVE'
        });
        const socket = { handshake: { auth: { machineKey: 'valid-key' } } };
        const next = jest.fn();
        await authMw(socket, next);
        expect(next).toHaveBeenCalledWith();
        expect(socket.userType).toBe('printer');
        expect(socket.machineId).toBe(MACHINE_ID);
      }
    });
  });

  describe('updateMachineStatus suspension disconnect', () => {
    test('emits machine_suspended and force-disconnects existing sockets', async () => {
      const emit = jest.fn();
      const disconnectSockets = jest.fn();
      const fakeIo = {
        to: jest.fn(() => ({ emit })),
        in: jest.fn(() => ({ disconnectSockets }))
      };
      mockPrisma.machine.findUnique.mockResolvedValueOnce({
        id: MACHINE_ID,
        status: 'ACTIVE',
        lastOnline: new Date(),
        printerDevices: []
      });
      mockPrisma.machine.update.mockResolvedValueOnce({
        id: MACHINE_ID,
        name: 'Main Shop Printer',
        status: 'SUSPENDED',
        machineKey: 'secret-key',
        lastOnline: new Date(),
        company: null
      });

      const res = await machinesService.updateMachineStatus(MACHINE_ID, 'SUSPENDED', fakeIo, { role: 'SUPERADMIN' });
      expect(res.status).toBe('SUSPENDED');
      expect(res.machineKey).toBeUndefined();
      expect(fakeIo.to).toHaveBeenCalledWith(`machine_${MACHINE_ID}`);
      expect(emit).toHaveBeenCalledWith('machine_suspended', expect.objectContaining({ message: expect.any(String) }));
      expect(fakeIo.in).toHaveBeenCalledWith(`machine_${MACHINE_ID}`);
      expect(disconnectSockets).toHaveBeenCalledWith(true);
    });
  });

  describe('POST /api/machines/:id/rotate-key', () => {
    function buildApp(fakeIo) {
      const app = express();
      app.use(express.json());
      app.set('io', fakeIo);
      app.use('/api/machines', machinesRoutes);
      app.use(errorHandler);
      return app;
    }

    test('enforces SUPERADMIN, readOnlyGuard, reason validation, and rotates key + disconnects sockets', async () => {
      const emit = jest.fn();
      const disconnectSockets = jest.fn();
      const fakeIo = {
        to: jest.fn(() => ({ emit })),
        in: jest.fn(() => ({ disconnectSockets }))
      };
      const app = buildApp(fakeIo);

      // 1. Non-SUPERADMIN rejected
      const franchisee = { id: 'fran-1', role: 'FRANCHISEE' };
      mockPrisma.user.findUnique.mockResolvedValueOnce(franchisee);
      const res403 = await request(app)
        .post(`/api/machines/${MACHINE_ID}/rotate-key`)
        .set('Authorization', `Bearer ${signAdminToken(franchisee)}`)
        .send({ reason: 'Rotating compromised staging machine key' });
      expect(res403.status).toBe(403);

      // 2. readOnlyGuard blocks mutation when ADMIN_READ_ONLY=true
      process.env.ADMIN_READ_ONLY = 'true';
      const superadmin = { id: 'super-1', role: 'SUPERADMIN' };
      mockPrisma.user.findUnique.mockResolvedValueOnce(superadmin);
      const resReadOnly = await request(app)
        .post(`/api/machines/${MACHINE_ID}/rotate-key`)
        .set('Authorization', `Bearer ${signAdminToken(superadmin)}`)
        .send({ reason: 'Rotating compromised staging machine key' });
      expect(resReadOnly.status).toBe(403);
      delete process.env.ADMIN_READ_ONLY;

      // 3. Short reason rejected with 400
      mockPrisma.user.findUnique.mockResolvedValueOnce(superadmin);
      const res400 = await request(app)
        .post(`/api/machines/${MACHINE_ID}/rotate-key`)
        .set('Authorization', `Bearer ${signAdminToken(superadmin)}`)
        .send({ reason: 'too short' });
      expect(res400.status).toBe(400);

      // 4. Valid rotation succeeds, clears installation identity, logs audit, disconnects sockets
      mockPrisma.user.findUnique.mockResolvedValueOnce(superadmin);
      mockPrisma.machine.findUnique.mockResolvedValueOnce({
        id: MACHINE_ID,
        name: 'Main Shop Printer',
        activeInstallationId: 'inst-1',
        installationKeyStatus: 'ACTIVE'
      });
      mockPrisma.machine.update.mockImplementationOnce(async ({ data }) => ({
        id: MACHINE_ID,
        name: 'Main Shop Printer',
        status: 'ACTIVE',
        machineKey: data.machineKey,
        activeInstallationId: data.activeInstallationId,
        installationKeyStatus: data.installationKeyStatus,
        company: null
      }));
      mockPrisma.activityLog.create.mockResolvedValueOnce({ id: 'log-1' });

      const res200 = await request(app)
        .post(`/api/machines/${MACHINE_ID}/rotate-key`)
        .set('Authorization', `Bearer ${signAdminToken(superadmin)}`)
        .send({ reason: 'Rotating compromised staging machine key' });

      expect(res200.status).toBe(200);
      expect(res200.body.success).toBe(true);
      expect(res200.body.machineKey).toMatch(/^[a-f0-9]{64}$/);
      expect(res200.body.machine.machineKey).toBeUndefined();
      expect(res200.body.machine.activeInstallationId).toBeNull();
      expect(res200.body.machine.installationKeyStatus).toBeNull();

      expect(mockPrisma.activityLog.create).toHaveBeenCalledTimes(1);
      const auditPayload = mockPrisma.activityLog.create.mock.calls[0][0].data;
      expect(auditPayload.action).toBe('MACHINE_KEY_ROTATED');
      expect(auditPayload.details).not.toContain(res200.body.machineKey);

      expect(fakeIo.to).toHaveBeenCalledWith(`machine_${MACHINE_ID}`);
      expect(emit).toHaveBeenCalledWith('machine_key_rotated', expect.objectContaining({ message: expect.any(String) }));
      expect(fakeIo.in).toHaveBeenCalledWith(`machine_${MACHINE_ID}`);
      expect(disconnectSockets).toHaveBeenCalledWith(true);
    });

    test('fails closed when PostgreSQL row-lock capability is unavailable', async () => {
      const originalTransaction = mockPrisma.$transaction.getMockImplementation();
      mockPrisma.$transaction.mockImplementation(async (fn) => fn({ machine: {} }));
      await expect(
        machinesService.rotateMachineKey(
          MACHINE_ID,
          'Rotation without row-lock capability',
          { id: 'super-1', role: 'SUPERADMIN' },
          null
        )
      ).rejects.toMatchObject({
        statusCode: 503,
        message: expect.stringMatching(/row-lock capability/i)
      });
      expect(mockPrisma.machine.findUnique).not.toHaveBeenCalled();
      mockPrisma.$transaction.mockImplementation(originalTransaction);
    });
    test('serializes concurrent rotations via FOR UPDATE and invalidates earlier returned key', async () => {
      const dbRow = {
        id: MACHINE_ID,
        name: 'Main Shop Printer',
        status: 'ACTIVE',
        machineKey: 'initial-key',
        activeInstallationId: null,
        installationKeyStatus: null,
        company: null
      };

      let lockChain = Promise.resolve();
      const queryRawSpies = [];
      const origTx = mockPrisma.$transaction.getMockImplementation();
      mockPrisma.$transaction.mockImplementation((fn) => {
        const queryRawSpy = jest.fn(async () => [{ id: dbRow.id }]);
        queryRawSpies.push(queryRawSpy);
        const run = lockChain.then(() => fn({
          $queryRaw: queryRawSpy,
          machine: {
            findUnique: jest.fn(async ({ where }) => (where.id === dbRow.id ? { ...dbRow } : null)),
            update: jest.fn(async ({ data }) => {
              Object.assign(dbRow, data);
              return { ...dbRow };
            })
          },
          activityLog: {
            create: jest.fn(async () => ({ id: 'log-conc' }))
          }
        }));
        lockChain = run.catch(() => {});
        return run;
      });

      const fakeIo = {
        to: jest.fn(() => ({ emit: jest.fn() })),
        in: jest.fn(() => ({ disconnectSockets: jest.fn() }))
      };
      const superadmin = { id: 'super-1', role: 'SUPERADMIN' };

      const [r1, r2] = await Promise.all([
        machinesService.rotateMachineKey(MACHINE_ID, 'First concurrent key rotation', superadmin, fakeIo),
        machinesService.rotateMachineKey(MACHINE_ID, 'Second concurrent key rotation', superadmin, fakeIo)
      ]);

      expect(queryRawSpies).toHaveLength(2);
      for (const spy of queryRawSpies) {
        expect(spy).toHaveBeenCalledTimes(1);
        const sqlArg = spy.mock.calls[0][0];
        const sqlText = Array.isArray(sqlArg?.strings) ? sqlArg.strings.join('?') : String(sqlArg?.sql || sqlArg);
        expect(sqlText).toMatch(/SELECT\s+id\s+FROM\s+"Machine"\s+WHERE\s+id\s*=\s*\?\s*FOR\s+UPDATE/i);
      }

      expect(r1.machineKey).not.toBe(r2.machineKey);
      expect(dbRow.machineKey).toBe(r2.machineKey);

      // Earlier returned key (r1.machineKey) must NOT authenticate once r2 committed
      mockPrisma.machine.findUnique.mockImplementationOnce(async ({ where }) => (
        where.machineKey === dbRow.machineKey ? { ...dbRow } : null
      ));
      const nextOld = jest.fn();
      await protectMachine({ headers: { 'x-machine-key': r1.machineKey } }, {}, nextOld);
      expect(nextOld.mock.calls[0][0].statusCode).toBe(401);

      // Latest key (r2.machineKey) authenticates cleanly
      mockPrisma.machine.findUnique.mockImplementationOnce(async ({ where }) => (
        where.machineKey === dbRow.machineKey ? { ...dbRow } : null
      ));
      const reqNew = { headers: { 'x-machine-key': r2.machineKey } };
      const nextNew = jest.fn();
      await protectMachine(reqNew, {}, nextNew);
      expect(nextNew).toHaveBeenCalledWith();
      expect(reqNew.machine.id).toBe(MACHINE_ID);

      mockPrisma.$transaction.mockImplementation(origTx);
    });
  });

  describe('fileAuth middleware', () => {
    test('denies SUSPENDED, REVOKED, and REPLACED machine keys with 401', async () => {
      for (const [status, keyStatus] of [['SUSPENDED', 'ACTIVE'], ['ACTIVE', 'REVOKED'], ['ACTIVE', 'REPLACED']]) {
        mockPrisma.machine.findUnique.mockResolvedValueOnce({
          id: MACHINE_ID,
          status,
          installationKeyStatus: keyStatus
        });
        const req = { headers: { 'x-machine-key': 'blocked-key' } };
        const next = jest.fn();
        await fileAuth(req, {}, next);
        expect(req.machine).toBeUndefined();
        expect(next).toHaveBeenCalledTimes(1);
        expect(next.mock.calls[0][0].statusCode).toBe(401);
      }
    });

    test('does not fall back to a valid JWT when an explicit Machine Key is invalid or blocked', async () => {
      const sessionToken = jwt.sign(
        { type: 'session', sessionId: 'sess-1', machineId: MACHINE_ID },
        process.env.JWT_SECRET
      );
      for (const machine of [
        null,
        { id: MACHINE_ID, status: 'SUSPENDED', installationKeyStatus: 'ACTIVE' },
        { id: MACHINE_ID, status: 'ACTIVE', installationKeyStatus: 'REVOKED' },
        { id: MACHINE_ID, status: 'ACTIVE', installationKeyStatus: 'REPLACED' }
      ]) {
        mockPrisma.machine.findUnique.mockResolvedValueOnce(machine);
        const req = {
          headers: {
            'x-machine-key': 'invalid-or-blocked-key',
            authorization: 'Bearer ' + sessionToken
          }
        };
        const next = jest.fn();
        await fileAuth(req, {}, next);
        expect(next).toHaveBeenCalledTimes(1);
        expect(next.mock.calls[0][0]).toMatchObject({ statusCode: 401 });
        expect(req.machine).toBeUndefined();
        expect(req.session).toBeUndefined();
      }
    });
    test('allows valid ACTIVE and INACTIVE machine keys', async () => {
      for (const status of ['ACTIVE', 'INACTIVE']) {
        mockPrisma.machine.findUnique.mockResolvedValueOnce({
          id: MACHINE_ID,
          status,
          installationKeyStatus: null
        });
        const req = { headers: { 'x-machine-key': 'valid-key' } };
        const next = jest.fn();
        await fileAuth(req, {}, next);
        expect(req.machine.id).toBe(MACHINE_ID);
        expect(next).toHaveBeenCalledWith();
      }
    });

    test('preserves JWT session and admin authorization and rejects unauthenticated requests', async () => {
      const sessionToken = jwt.sign({ type: 'session', sessionId: 'sess-1', machineId: MACHINE_ID }, process.env.JWT_SECRET);
      const reqSession = { headers: { authorization: `Bearer ${sessionToken}` } };
      const nextSession = jest.fn();
      await fileAuth(reqSession, {}, nextSession);
      expect(reqSession.session).toEqual({ sessionId: 'sess-1', machineId: MACHINE_ID });
      expect(nextSession).toHaveBeenCalledWith();

      const adminToken = signAdminToken({ id: 'super-1', role: 'SUPERADMIN' });
      mockPrisma.user.findUnique.mockResolvedValueOnce({ id: 'super-1', role: 'SUPERADMIN' });
      const reqAdmin = { headers: { authorization: `Bearer ${adminToken}` } };
      const nextAdmin = jest.fn();
      await fileAuth(reqAdmin, {}, nextAdmin);
      expect(reqAdmin.user).toEqual({ id: 'super-1', role: 'SUPERADMIN' });
      expect(nextAdmin).toHaveBeenCalledWith();

      const nextUnauth = jest.fn();
      await fileAuth({ headers: {} }, {}, nextUnauth);
      expect(nextUnauth.mock.calls[0][0].statusCode).toBe(401);
    });
  });
});
