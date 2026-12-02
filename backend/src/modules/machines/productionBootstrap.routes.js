'use strict';

const express = require('express');
const crypto = require('crypto');
const prisma = require('../../utils/prisma');
const AppError = require('../../utils/AppError');
const logger = require('../../utils/logger');
const machinesService = require('./machines.service');
const printerDiscoveryService = require('../../services/printerDiscovery.service');
const printerQrService = require('../../services/printerQr.service');
const { pushPrinterDeviceRegistrySync } = require('../../services/printerAgentProtocol.service');

const router = express.Router();

const bootstrapTokenGuard = (req, res, next) => {
  const expected = process.env.PRINTGO_PROVISIONING_BOOTSTRAP_TOKEN;
  const expiresAt = Date.parse(process.env.PRINTGO_PROVISIONING_BOOTSTRAP_EXPIRES_AT || '');
  const supplied = req.get('x-printgo-provisioning-token');

  // Disabled by default, and automatically expires even if the environment
  // variable is accidentally left configured.
  if (!expected || !Number.isFinite(expiresAt) || Date.now() > expiresAt ||
      typeof supplied !== 'string' || supplied.length > 256) {
    return res.status(404).json({ success: false, error: 'Not found' });
  }

  const expectedBuffer = Buffer.from(expected, 'utf8');
  const suppliedBuffer = Buffer.from(supplied, 'utf8');
  if (expectedBuffer.length !== suppliedBuffer.length ||
      !crypto.timingSafeEqual(expectedBuffer, suppliedBuffer)) {
    return res.status(404).json({ success: false, error: 'Not found' });
  }

  return next();
};

router.use(bootstrapTokenGuard);

const getSuperadminActor = async () => {
  const actor = await prisma.user.findFirst({
    where: { role: 'SUPERADMIN' },
    select: { id: true, email: true, role: true, companyId: true }
  });
  if (!actor) throw new AppError('No Superadmin account is available to audit this provisioning action.', 503);
  return actor;
};

const requireText = (value, field, maxLength = 120) => {
  if (typeof value !== 'string') throw new AppError(field + ' is required.', 400);
  const clean = value.trim();
  if (!clean || clean.length > maxLength || /[\u0000-\u001f\u007f]/.test(clean)) {
    throw new AppError(field + ' must be a non-empty value of at most ' + maxLength + ' characters.', 400);
  }
  return clean;
};

router.post('/machine', async (req, res, next) => {
  try {
    const name = requireText(req.body?.name, 'name', 100);
    const location = requireText(req.body?.location, 'location', 240);
    const printerModel = requireText(req.body?.printerModel, 'printerModel', 120);
    const connectionType = requireText(req.body?.connectionType, 'connectionType', 40);
    const publicKeyPem = typeof req.body?.publicKeyPem === 'string' ? req.body.publicKeyPem.trim() : '';
    if (!publicKeyPem || publicKeyPem.length > 12000) throw new AppError('A valid RSA public key is required.', 400);

    let publicKey;
    try {
      publicKey = crypto.createPublicKey(publicKeyPem);
    } catch {
      throw new AppError('A valid RSA public key is required.', 400);
    }
    if (publicKey.type !== 'public' ||
        publicKey.asymmetricKeyType !== 'rsa' ||
        (publicKey.asymmetricKeyDetails?.modulusLength || 0) < 2048) {
      throw new AppError('The supplied public key must be RSA with at least 2048 bits.', 400);
    }

    const actor = await getSuperadminActor();
    const matches = await prisma.machine.findMany({
      where: { name, location },
      take: 2,
      include: { printerDevices: true }
    });
    if (matches.length > 1) {
      throw new AppError('Multiple Machines already use this exact name and location. Manual review is required; no duplicate was created.', 409);
    }

    let machine;
    let reusedExisting = false;
    if (matches.length === 1) {
      machine = matches[0];
      reusedExisting = true;
      if (machine.status === 'SUSPENDED') {
        throw new AppError('The matching Machine is suspended; provisioning stopped without changing it.', 409);
      }
      if (typeof machine.machineKey !== 'string' || !machine.machineKey) {
        throw new AppError('The matching Machine has no usable Machine key. Manual review is required.', 409);
      }
    } else {
      machine = await machinesService.createMachine({
        name,
        location,
        printerModel,
        connectionType,
        paymentMode: 'CASH_AT_COUNTER'
      });
      await prisma.activityLog.create({
        data: {
          action: 'PRODUCTION_MACHINE_PROVISIONED',
          details: JSON.stringify({
            machineName: name,
            location,
            printerModel,
            connectionType,
            paymentMode: 'CASH_AT_COUNTER'
          }),
          userId: actor.id,
          machineId: machine.id
        }
      });
    }

    const ciphertext = crypto.publicEncrypt({
      key: publicKey,
      padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: 'sha256'
    }, Buffer.from(machine.machineKey, 'utf8')).toString('base64');

    const fingerprint = crypto.createHash('sha256')
      .update(machine.machineKey, 'utf8')
      .digest('hex')
      .slice(0, 16);

    const defaultDevice = (machine.printerDevices || []).find((device) => device.isDefault) ||
      (machine.printerDevices || [])[0] || null;

    logger.info('[PROVISIONING BOOTSTRAP] Machine ' + machine.id + ' provisioned/reused; key fingerprint ' + fingerprint + '. Plaintext key was not logged.');

    return res.status(reusedExisting ? 200 : 201).json({
      success: true,
      reusedExisting,
      machine: {
        id: machine.id,
        name: machine.name,
        location: machine.location,
        status: machine.status
      },
      printerDevice: defaultDevice ? {
        id: defaultDevice.id,
        displayName: defaultDevice.displayName,
        status: defaultDevice.status,
        isDefault: defaultDevice.isDefault
      } : null,
      machineKey: {
        algorithm: 'RSA-OAEP-SHA256',
        encoding: 'base64',
        ciphertext
      },
      keyFingerprint: fingerprint
    });
  } catch (error) {
    return next(error);
  }
});

router.get('/machine/:machineId', async (req, res, next) => {
  try {
    const machine = await machinesService.getMachineById(req.params.machineId, await getSuperadminActor());
    const details = await prisma.machine.findUnique({
      where: { id: req.params.machineId },
      select: {
        id: true,
        status: true,
        lastOnline: true,
        printerDevices: {
          orderBy: { sortOrder: 'asc' },
          select: {
            id: true,
            displayName: true,
            windowsPrinterName: true,
            portName: true,
            driverName: true,
            status: true,
            healthStatus: true,
            approvedAt: true,
            isDefault: true,
            lastDiscoveredAt: true
          }
        }
      }
    });
    if (!details) throw new AppError('Machine not found.', 404);
    return res.status(200).json({
      success: true,
      machine: {
        id: machine.id,
        name: machine.name,
        status: details.status,
        lastOnline: details.lastOnline
      },
      printerDevices: details.printerDevices
    });
  } catch (error) {
    return next(error);
  }
});

router.post('/printer-discovery/approve', async (req, res, next) => {
  try {
    const machineId = requireText(req.body?.machineId, 'machineId', 64);
    const discoveryId = requireText(req.body?.discoveryId, 'discoveryId', 64);
    const actor = await getSuperadminActor();
    const discovery = await prisma.printerDiscovery.findUnique({
      where: { id: discoveryId },
      select: { id: true, machineId: true }
    });
    if (!discovery || discovery.machineId !== machineId) {
      throw new AppError('The selected printer discovery does not belong to the requested Production Machine.', 404);
    }

    const result = await printerDiscoveryService.approvePrinterDiscovery(
      discoveryId,
      {
        displayName: req.body?.displayName,
        isDefault: req.body?.isDefault === true
      },
      actor,
      prisma
    );

    const io = req.app?.get?.('io');
    if (io) await pushPrinterDeviceRegistrySync(io, prisma, machineId, req.logger);

    return res.status(result.alreadyApproved ? 200 : 201).json({
      success: true,
      alreadyApproved: result.alreadyApproved,
      device: {
        id: result.device.id,
        machineId: result.device.machineId,
        displayName: result.device.displayName,
        windowsPrinterName: result.device.windowsPrinterName,
        portName: result.device.portName,
        driverName: result.device.driverName,
        status: result.device.status,
        approvedAt: result.device.approvedAt,
        isDefault: result.device.isDefault
      }
    });
  } catch (error) {
    return next(error);
  }
});

router.post('/machine/:machineId/activate', async (req, res, next) => {
  try {
    const actor = await getSuperadminActor();
    const machine = await machinesService.updateMachineStatus(
      req.params.machineId,
      'ACTIVE',
      req.app?.get?.('io'),
      actor
    );
    return res.status(200).json({
      success: true,
      machine: {
        id: machine.id,
        name: machine.name,
        status: machine.status,
        lastOnline: machine.lastOnline
      }
    });
  } catch (error) {
    return next(error);
  }
});

router.post('/printer-device/:printerDeviceId/qr', async (req, res, next) => {
  try {
    const actor = await getSuperadminActor();
    const label = typeof req.body?.label === 'string' ? req.body.label.trim() : '';
    const qr = await printerQrService.generatePrinterDeviceQr(
      req.params.printerDeviceId,
      { label },
      actor
    );
    return res.status(201).json({
      success: true,
      qr: {
        id: qr.id,
        label: qr.label,
        status: qr.status,
        publicCode: qr.publicCode,
        targetUrl: qr.targetUrl,
        machineId: qr.machineId,
        printerDeviceId: qr.printerDeviceId
      }
    });
  } catch (error) {
    return next(error);
  }
});

module.exports = router;
