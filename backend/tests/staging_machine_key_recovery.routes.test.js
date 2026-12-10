const crypto = require('crypto');
const express = require('express');
const request = require('supertest');
jest.mock('../src/utils/prisma', () => ({
  machine: { findUnique: jest.fn() }, user: { findFirst: jest.fn() }, activityLog: { create: jest.fn() }
}));
jest.mock('../src/utils/logger', () => ({ info: jest.fn(), error: jest.fn() }));
const prisma = require('../src/utils/prisma');
const router = require('../src/modules/machines/stagingMachineKeyRecovery.routes');
const machineId = '62260853-a2af-48fc-8ffe-1307cb1242b9';
const keyMaterial = crypto.randomBytes(32).toString('hex');
const token = crypto.randomBytes(32).toString('hex');
const envKeys = ['APP_ENV','RENDER','RENDER_SERVICE_ID','RENDER_SERVICE_NAME','RENDER_GIT_BRANCH','STAGING_MACHINE_KEY_RECOVERY_ENABLED','STAGING_MACHINE_KEY_RECOVERY_TOKEN','STAGING_MACHINE_KEY_RECOVERY_EXPIRES_AT'];
const saved = Object.fromEntries(envKeys.map(k => [k, process.env[k]]));
const app = () => { const a = express(); a.use(express.json()); a.use('/api/internal-staging-recovery', router); return a; };
const keyPair = () => crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
const send = (pub, id = machineId) => request(app()).post(`/api/internal-staging-recovery/machine/${id}`).set('x-staging-machine-key-recovery-token', token).send({ publicKeyPem: pub });
beforeEach(() => {
  jest.clearAllMocks();
  Object.assign(process.env, { APP_ENV:'staging', RENDER:'true', RENDER_SERVICE_ID:'srv-dbqpapon74is73csbc80', RENDER_SERVICE_NAME:'printgo-backend-staging', RENDER_GIT_BRANCH:'release/phase4-qr-flow-2026-12-08', STAGING_MACHINE_KEY_RECOVERY_ENABLED:'true', STAGING_MACHINE_KEY_RECOVERY_TOKEN:token, STAGING_MACHINE_KEY_RECOVERY_EXPIRES_AT:new Date(Date.now()+5*60_000).toISOString() });
  prisma.machine.findUnique.mockResolvedValue({ id:machineId, name:'PR79-STAGING-SOAK', location:'Staging Test Environment', status:'INACTIVE', machineKey:keyMaterial });
  prisma.user.findFirst.mockResolvedValue({ id:'staging-superadmin-id' });
  prisma.activityLog.create.mockResolvedValue({ id:'activity-id' });
});
afterAll(() => { for (const k of envKeys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

test('returns only RSA-encrypted existing key material and records a staging audit event', async () => {
  const kp = keyPair(); const res = await send(kp.publicKey);
  expect(res.status).toBe(200);
  expect(res.body.machine).toEqual({ id:machineId, name:'PR79-STAGING-SOAK', location:'Staging Test Environment', status:'INACTIVE' });
  expect(JSON.stringify(res.body)).not.toContain(keyMaterial);
  const plain = crypto.privateDecrypt({ key:kp.privateKey, padding:crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash:'sha256' }, Buffer.from(res.body.machineKey.ciphertext,'base64')).toString('utf8');
  expect(plain).toBe(keyMaterial);
  expect(prisma.activityLog.create).toHaveBeenCalledWith({ data:expect.objectContaining({ action:'STAGING_MACHINE_KEY_RECOVERY', machineId, userId:'staging-superadmin-id' }) });
});

test.each([
  ['production environment',{APP_ENV:'production'}], ['wrong service id',{RENDER_SERVICE_ID:'srv-production'}],
  ['wrong service name',{RENDER_SERVICE_NAME:'printgo-backend-production'}], ['wrong branch',{RENDER_GIT_BRANCH:'main'}],
  ['feature flag disabled',{STAGING_MACHINE_KEY_RECOVERY_ENABLED:'false'}]
])('fails closed for %s', async (_label, overrides) => { Object.assign(process.env,overrides); expect((await send(keyPair().publicKey)).status).toBe(404); expect(prisma.machine.findUnique).not.toHaveBeenCalled(); });

test('rejects missing, wrong, or expired token', async () => {
  delete process.env.STAGING_MACHINE_KEY_RECOVERY_TOKEN; expect((await send(keyPair().publicKey)).status).toBe(404);
  process.env.STAGING_MACHINE_KEY_RECOVERY_TOKEN=token; process.env.STAGING_MACHINE_KEY_RECOVERY_EXPIRES_AT=new Date(Date.now()-1000).toISOString();
  expect((await send(keyPair().publicKey)).status).toBe(404);
  process.env.STAGING_MACHINE_KEY_RECOVERY_EXPIRES_AT=new Date(Date.now()+5*60_000).toISOString();
  const res=await request(app()).post(`/api/internal-staging-recovery/machine/${machineId}`).set('x-staging-machine-key-recovery-token','wrong').send({publicKeyPem:keyPair().publicKey});
  expect(res.status).toBe(404); expect(prisma.machine.findUnique).not.toHaveBeenCalled();
});

test('restricts request to the fixed machine and exact body shape', async () => {
  expect((await send(keyPair().publicKey,'another-id')).status).toBe(404);
  const res=await request(app()).post(`/api/internal-staging-recovery/machine/${machineId}`).set('x-staging-machine-key-recovery-token',token).send({publicKeyPem:keyPair().publicKey, extra:'blocked'});
  expect(res.status).toBe(404); expect(prisma.machine.findUnique).not.toHaveBeenCalled();
});

test('refuses an ineligible or changed machine without returning encrypted material', async () => {
  prisma.machine.findUnique.mockResolvedValue({ id:machineId, name:'S3K', location:'Staging Test Environment', status:'INACTIVE', machineKey:keyMaterial });
  const res=await send(keyPair().publicKey); expect(res.status).toBe(409); expect(res.body.machineKey).toBeUndefined(); expect(prisma.activityLog.create).not.toHaveBeenCalled();
});

test('rejects invalid RSA public key before reading the database', async () => { const res=await send('not-a-public-key'); expect(res.status).toBe(400); expect(prisma.machine.findUnique).not.toHaveBeenCalled(); });
