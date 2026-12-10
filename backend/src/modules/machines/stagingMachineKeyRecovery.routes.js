'use strict';
const crypto = require('crypto');
const express = require('express');
const prisma = require('../../utils/prisma');
const logger = require('../../utils/logger');
const router = express.Router();
const TARGET = Object.freeze({
  serviceId: 'srv-dbqpapon74is73csbc80',
  serviceName: 'printgo-backend-staging',
  branch: 'release/phase4-qr-flow-2026-12-08',
  machineId: '62260853-a2af-48fc-8ffe-1307cb1242b9',
  machineName: 'PR79-STAGING-SOAK',
  location: 'Staging Test Environment'
});
const MAX_TTL_MS = 30 * 60 * 1000;
const deny = (res) => res.status(404).json({ success: false, error: 'Not found' });
const sameSecret = (a, b) => {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  return left.length === right.length && crypto.timingSafeEqual(left, right);
};
const stagingRuntime = () => process.env.APP_ENV === 'staging' &&
  process.env.RENDER === 'true' &&
  process.env.RENDER_SERVICE_ID === TARGET.serviceId &&
  process.env.RENDER_SERVICE_NAME === TARGET.serviceName &&
  process.env.RENDER_GIT_BRANCH === TARGET.branch &&
  process.env.STAGING_MACHINE_KEY_RECOVERY_ENABLED === 'true';

router.post('/machine/:machineId', async (req, res) => {
  if (!stagingRuntime()) return deny(res);
  const expected = process.env.STAGING_MACHINE_KEY_RECOVERY_TOKEN;
  const expiry = Date.parse(process.env.STAGING_MACHINE_KEY_RECOVERY_EXPIRES_AT || '');
  const now = Date.now();
  if (!expected || expected.length < 32 || !Number.isFinite(expiry) || expiry <= now ||
      expiry - now > MAX_TTL_MS ||
      !sameSecret(expected, req.get('x-staging-machine-key-recovery-token'))) return deny(res);
  if (req.params.machineId !== TARGET.machineId || !req.body ||
      Object.keys(req.body).length !== 1 || typeof req.body.publicKeyPem !== 'string' ||
      req.body.publicKeyPem.length > 12000) return deny(res);

  let publicKey;
  try { publicKey = crypto.createPublicKey(req.body.publicKeyPem); }
  catch { return res.status(400).json({ success: false, error: 'A valid RSA public key is required.' }); }
  if (publicKey.type !== 'public' || publicKey.asymmetricKeyType !== 'rsa' ||
      (publicKey.asymmetricKeyDetails?.modulusLength || 0) < 2048) {
    return res.status(400).json({ success: false, error: 'RSA public key must be at least 2048 bits.' });
  }

  try {
    const machine = await prisma.machine.findUnique({
      where: { id: TARGET.machineId },
      select: { id: true, name: true, location: true, status: true, machineKey: true }
    });
    if (!machine || machine.id !== TARGET.machineId || machine.name !== TARGET.machineName ||
        machine.location !== TARGET.location || machine.status !== 'INACTIVE' ||
        typeof machine.machineKey !== 'string' || machine.machineKey.length < 32) {
      return res.status(409).json({ success: false, error: 'The exact Staging test machine is not eligible for key recovery.' });
    }

    const ciphertext = crypto.publicEncrypt({
      key: publicKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256'
    }, Buffer.from(machine.machineKey, 'utf8')).toString('base64');
    const fingerprint = crypto.createHash('sha256').update(machine.machineKey, 'utf8').digest('hex').slice(0, 16);
    const actor = await prisma.user.findFirst({ where: { role: 'SUPERADMIN' }, select: { id: true } });
    await prisma.activityLog.create({ data: {
      action: 'STAGING_MACHINE_KEY_RECOVERY',
      details: JSON.stringify({ machineName: TARGET.machineName, machineId: TARGET.machineId,
        method: 'RSA-OAEP-SHA256', keyFingerprint: fingerprint, outcome: 'ENCRYPTED_HANDOFF' }),
      userId: actor?.id || null, machineId: TARGET.machineId, ipAddress: req.ip || null
    } });
    logger.info('[STAGING KEY RECOVERY] Encrypted handoff completed for fixed Staging test machine; plaintext secret was not logged.');
    return res.status(200).json({ success: true,
      machine: { id: machine.id, name: machine.name, location: machine.location, status: machine.status },
      machineKey: { algorithm: 'RSA-OAEP-SHA256', encoding: 'base64', ciphertext },
      keyFingerprint: fingerprint
    });
  } catch (error) {
    logger.error('[STAGING KEY RECOVERY] Request failed.', { error: error.message });
    return res.status(500).json({ success: false, error: 'Staging key recovery failed.' });
  }
});
module.exports = router;
