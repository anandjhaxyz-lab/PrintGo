const crypto = require('crypto');
const express = require('express');
const request = require('supertest');

jest.mock('../src/utils/prisma', () => ({
  user: { findFirst: jest.fn() },
  machine: { findMany: jest.fn() },
  activityLog: { create: jest.fn() },
  printerDiscovery: { findUnique: jest.fn(), findFirst: jest.fn() },
  printerDevice: {
    findFirst: jest.fn(),
    findMany: jest.fn(),
    updateMany: jest.fn(),
    update: jest.fn()
  },
  $queryRaw: jest.fn(),
  $transaction: jest.fn()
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
    prisma.$transaction.mockImplementation(async (callback) => callback(prisma));
    prisma.$queryRaw.mockResolvedValue([{ id: 'machine-hyderabad-prod' }]);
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

  test('transfers the Machine default from its placeholder to the exact approved physical queue', async () => {
    const device = {
      id: 'device-epson',
      machineId: 'machine-hyderabad-prod',
      displayName: 'Epson L6460',
      windowsPrinterName: 'EPSON L6460 Series',
      status: 'ACTIVE',
      approvedAt: new Date(),
      isDefault: false
    };
    prisma.printerDevice.findFirst.mockResolvedValue(device);
    prisma.printerDevice.findMany.mockResolvedValue([
      { id: 'device-default-placeholder', displayName: 'S3K Hyderabad Production - Default Printer', windowsPrinterName: null }
    ]);
    prisma.printerDiscovery.findFirst.mockResolvedValue({ id: 'discovery-epson' });
    prisma.printerDevice.updateMany.mockResolvedValue({ count: 1 });
    prisma.printerDevice.update.mockResolvedValue({ ...device, isDefault: true });

    const response = await request(buildApp())
      .post('/machine/machine-hyderabad-prod/default-printer')
      .set('x-printgo-provisioning-token', token)
      .send({ windowsPrinterName: 'EPSON L6460 Series' });

    expect(response.status).toBe(200);
    expect(response.body.success).toBe(true);
    expect(response.body.alreadyDefault).toBe(false);
    expect(response.body.previousDefaultDeviceIds).toEqual(['device-default-placeholder']);
    expect(response.body.device).toEqual(expect.objectContaining({
      id: 'device-epson',
      windowsPrinterName: 'EPSON L6460 Series',
      isDefault: true,
      status: 'ACTIVE'
    }));
    expect(prisma.printerDevice.updateMany).toHaveBeenCalledWith({
      where: { machineId: 'machine-hyderabad-prod', isDefault: true },
      data: { isDefault: false }
    });
    expect(prisma.printerDevice.update).toHaveBeenCalledWith({
      where: { id: 'device-epson' },
      data: { isDefault: true }
    });
    expect(prisma.activityLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: 'PRINTER_DEVICE_DEFAULT_TRANSFERRED',
        machineId: 'machine-hyderabad-prod',
        userId: actor.id
      })
    });
  });

  test('does not change the default when the exact physical queue is not active and approved', async () => {
    prisma.printerDevice.findFirst.mockResolvedValue({
      id: 'device-epson',
      machineId: 'machine-hyderabad-prod',
      windowsPrinterName: 'EPSON L6460 Series',
      status: 'DISABLED',
      approvedAt: null,
      isDefault: false
    });

    const response = await request(buildApp())
      .post('/machine/machine-hyderabad-prod/default-printer')
      .set('x-printgo-provisioning-token', token)
      .send({ windowsPrinterName: 'EPSON L6460 Series' });

    expect(response.status).toBe(409);
    expect(prisma.printerDevice.updateMany).not.toHaveBeenCalled();
    expect(prisma.printerDevice.update).not.toHaveBeenCalled();
  });
});
