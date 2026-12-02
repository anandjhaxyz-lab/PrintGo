const crypto = require('crypto');
const express = require('express');
const request = require('supertest');

jest.mock('../src/utils/prisma', () => ({
  user: { findFirst: jest.fn() },
  machine: { findMany: jest.fn() },
  activityLog: { create: jest.fn() },
  printerDiscovery: { findUnique: jest.fn() }
}));

jest.mock('../src/modules/machines/machines.service', () => ({
  createMachine: jest.fn(),
  getMachineById: jest.fn(),
  updateMachineStatus: jest.fn()
}));

jest.mock('../src/services/printerDiscovery.service', () => ({
  approvePrinterDiscovery: jest.fn()
}));

jest.mock('../src/services/printerQr.service', () => ({
  generatePrinterDeviceQr: jest.fn()
}));

jest.mock('../src/services/printerAgentProtocol.service', () => ({
  pushPrinterDeviceRegistrySync: jest.fn()
}));

const prisma = require('../src/utils/prisma');
const machinesService = require('../src/modules/machines/machines.service');
const router = require('../src/modules/machines/productionBootstrap.routes');

const actor = {
  id: 'superadmin-a',
  email: 'superadmin@example.test',
  role: 'SUPERADMIN',
  companyId: null
};

const buildApp = () => {
  const app = express();
  app.use(express.json());
  app.use(router);
  app.use((error, req, res, next) => {
    res.status(error.statusCode || 500).json({ success: false, error: error.message });
  });
  return app;
};

describe('temporary Production provisioning bootstrap route', () => {
  const savedToken = process.env.PRINTGO_PROVISIONING_BOOTSTRAP_TOKEN;
  const savedExpiry = process.env.PRINTGO_PROVISIONING_BOOTSTRAP_EXPIRES_AT;
  const token = 'test-bootstrap-token-'.repeat(4);

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.PRINTGO_PROVISIONING_BOOTSTRAP_TOKEN = token;
    process.env.PRINTGO_PROVISIONING_BOOTSTRAP_EXPIRES_AT = new Date(Date.now() + 60_000).toISOString();
    prisma.user.findFirst.mockResolvedValue(actor);
    prisma.machine.findMany.mockResolvedValue([]);
    prisma.activityLog.create.mockResolvedValue({ id: 'activity-a' });
  });

  afterAll(() => {
    if (savedToken === undefined) delete process.env.PRINTGO_PROVISIONING_BOOTSTRAP_TOKEN;
    else process.env.PRINTGO_PROVISIONING_BOOTSTRAP_TOKEN = savedToken;
    if (savedExpiry === undefined) delete process.env.PRINTGO_PROVISIONING_BOOTSTRAP_EXPIRES_AT;
    else process.env.PRINTGO_PROVISIONING_BOOTSTRAP_EXPIRES_AT = savedExpiry;
  });

  test('is not reachable without the short-lived token configuration', async () => {
    delete process.env.PRINTGO_PROVISIONING_BOOTSTRAP_TOKEN;
    const response = await request(buildApp()).post('/machine').send({});
    expect(response.status).toBe(404);
    expect(machinesService.createMachine).not.toHaveBeenCalled();
  });

  test('encrypts the one-time Machine key for the supplied RSA public key', async () => {
    const pair = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
    });

    const rawMachineKey = 'test-only-opaque-machine-key-never-return-this';
    const defaultDevice = {
      id: 'device-default-a',
      displayName: 'Hyderabad Main Shop - Default Printer',
      status: 'DISCOVERY_REQUIRED',
      isDefault: true
    };
    machinesService.createMachine.mockResolvedValue({
      id: 'machine-hyderabad-prod',
      name: 'Hyderabad Main Shop - Production',
      location: 'Hyderabad, Telangana, India',
      status: 'INACTIVE',
      machineKey: rawMachineKey,
      printerDevices: [defaultDevice]
    });

    const response = await request(buildApp())
      .post('/machine')
      .set('x-printgo-provisioning-token', token)
      .send({
        name: 'Hyderabad Main Shop - Production',
        location: 'Hyderabad, Telangana, India',
        printerModel: 'EPSON L6460 Series',
        connectionType: 'NETWORK',
        publicKeyPem: pair.publicKey
      });

    expect(response.status).toBe(201);
    expect(machinesService.createMachine).toHaveBeenCalledWith({
      name: 'Hyderabad Main Shop - Production',
      location: 'Hyderabad, Telangana, India',
      printerModel: 'EPSON L6460 Series',
      connectionType: 'NETWORK',
      paymentMode: 'CASH_AT_COUNTER'
    });
    expect(response.body.machine.id).toBe('machine-hyderabad-prod');
    expect(response.body.machine.status).toBe('INACTIVE');
    expect(response.body.printerDevice.id).toBe('device-default-a');
    expect(response.body.machineKey.algorithm).toBe('RSA-OAEP-SHA256');
    expect(JSON.stringify(response.body)).not.toContain(rawMachineKey);

    const decrypted = crypto.privateDecrypt({
      key: pair.privateKey,
      padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: 'sha256'
    }, Buffer.from(response.body.machineKey.ciphertext, 'base64')).toString('utf8');
    expect(decrypted).toBe(rawMachineKey);
  });

  test('rejects an incorrect token without revealing endpoint existence', async () => {
    const response = await request(buildApp())
      .post('/machine')
      .set('x-printgo-provisioning-token', 'wrong-token')
      .send({});
    expect(response.status).toBe(404);
    expect(machinesService.createMachine).not.toHaveBeenCalled();
  });

  test('rejects an expired bootstrap window', async () => {
    process.env.PRINTGO_PROVISIONING_BOOTSTRAP_EXPIRES_AT = new Date(Date.now() - 1000).toISOString();
    const response = await request(buildApp())
      .post('/machine')
      .set('x-printgo-provisioning-token', token)
      .send({});
    expect(response.status).toBe(404);
    expect(machinesService.createMachine).not.toHaveBeenCalled();
  });
});
