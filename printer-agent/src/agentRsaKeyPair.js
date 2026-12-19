'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { applyStrictWindowsFileAcl, verifyStrictWindowsFileAcl } = require('./windowsFileAcl');

class AgentRsaKeyPairError extends Error {
  constructor(code, message, options = {}) {
    super('[' + code + '] ' + message, options);
    this.name = 'AgentRsaKeyPairError';
    this.code = code;
  }
}

function getKeyPaths(keysDir) {
  const dir = keysDir || path.join(__dirname, '../keys');
  return { keysDir: dir, publicKeyPath: path.join(dir, 'public.pem'), privateKeyPath: path.join(dir, 'private.pem') };
}

function loadAgentRsaKeyPair(options = {}) {
  const paths = getKeyPaths(options.keysDir);
  const publicExists = fs.existsSync(paths.publicKeyPath);
  const privateExists = fs.existsSync(paths.privateKeyPath);
  if (!publicExists || !privateExists) {
    const missing = [!publicExists ? 'public.pem' : null, !privateExists ? 'private.pem' : null].filter(Boolean).join(', ');
    throw new AgentRsaKeyPairError('AGENT_KEYPAIR_MISSING', 'Required Agent RSA key file(s) missing: ' + missing + '. Startup aborted; automatic key regeneration is disabled.');
  }
  try {
    verifyStrictWindowsFileAcl(paths.privateKeyPath);
  } catch (error) {
    throw new AgentRsaKeyPairError('AGENT_PRIVATE_KEY_ACL_INVALID', 'Existing Agent RSA private-key permissions are not secure. Startup is blocked; operator recovery is required.', { cause: error });
  }
  let publicKeyPem;
  let privateKeyPem;
  try {
    publicKeyPem = fs.readFileSync(paths.publicKeyPath, 'utf8');
    privateKeyPem = fs.readFileSync(paths.privateKeyPath, 'utf8');
    if (!publicKeyPem.trim() || !privateKeyPem.trim()) throw new Error('One or both PEM files are empty.');
    const publicKey = crypto.createPublicKey(publicKeyPem);
    const privateKey = crypto.createPrivateKey(privateKeyPem);
    if (publicKey.asymmetricKeyType !== 'rsa' || privateKey.asymmetricKeyType !== 'rsa') throw new Error('Agent key files must contain an RSA keypair.');
    const storedPublicDer = publicKey.export({ type: 'spki', format: 'der' });
    const derivedPublicDer = crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'der' });
    if (!storedPublicDer.equals(derivedPublicDer)) throw new Error('Public and private PEM files do not form a matching RSA keypair.');
  } catch (error) {
    throw new AgentRsaKeyPairError('AGENT_KEYPAIR_INVALID', 'Existing Agent RSA keypair is unreadable, invalid, or mismatched. Key files were not modified.', { cause: error });
  }
  return { publicKeyPem, privateKeyPem, publicKeyPath: paths.publicKeyPath, privateKeyPath: paths.privateKeyPath, created: false };
}

/** Called only by the explicitly invoked fresh-install provisioner. */
function provisionAgentRsaKeyPair(options = {}) {
  const paths = getKeyPaths(options.keysDir);
  const publicExists = fs.existsSync(paths.publicKeyPath);
  const privateExists = fs.existsSync(paths.privateKeyPath);
  if (publicExists || privateExists) {
    if (!publicExists || !privateExists) {
      const missing = [!publicExists ? 'public.pem' : null, !privateExists ? 'private.pem' : null].filter(Boolean).join(', ');
      throw new AgentRsaKeyPairError('AGENT_KEYPAIR_INCOMPLETE', 'Refusing to generate or replace an incomplete Agent RSA keypair. Missing: ' + missing + '. Operator recovery is required.');
    }
    return loadAgentRsaKeyPair({ keysDir: paths.keysDir });
  }
  fs.mkdirSync(paths.keysDir, { recursive: true });
  const generated = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });
  const generatedPublic = crypto.createPublicKey(generated.publicKey);
  const generatedPrivate = crypto.createPrivateKey(generated.privateKey);
  if (generatedPublic.asymmetricKeyType !== 'rsa' || generatedPrivate.asymmetricKeyType !== 'rsa' ||
      !generatedPublic.export({ type: 'spki', format: 'der' }).equals(
        crypto.createPublicKey(generatedPrivate).export({ type: 'spki', format: 'der' })
      )) {
    throw new AgentRsaKeyPairError('AGENT_KEYPAIR_GENERATION_INVALID', 'Generated Agent RSA keypair failed validation.');
  }
  let publicCreated = false;
  let privateCreated = false;
  let publicFd = null;
  let privateFd = null;
  try {
    // Open exclusively first so ownership is recorded even if a subsequent write fails.
    publicFd = fs.openSync(paths.publicKeyPath, 'wx', 0o600);
    publicCreated = true;
    fs.writeFileSync(publicFd, generated.publicKey, { encoding: 'utf8' });
    fs.fsyncSync(publicFd);
    fs.closeSync(publicFd);
    publicFd = null;

    privateFd = fs.openSync(paths.privateKeyPath, 'wx', 0o600);
    privateCreated = true;
    fs.writeFileSync(privateFd, generated.privateKey, { encoding: 'utf8' });
    fs.fsyncSync(privateFd);
    fs.closeSync(privateFd);
    privateFd = null;

    try {
      applyStrictWindowsFileAcl(paths.privateKeyPath);
    } catch (error) {
      throw new AgentRsaKeyPairError('AGENT_PRIVATE_KEY_ACL_APPLY_FAILED', 'Could not secure the newly created Agent RSA private key. Fresh provisioning is aborted.', { cause: error });
    }

    const loaded = loadAgentRsaKeyPair({ keysDir: paths.keysDir });
    return { ...loaded, created: true };
  } catch (error) {
    if (publicFd !== null) { try { fs.closeSync(publicFd); } catch {} }
    if (privateFd !== null) { try { fs.closeSync(privateFd); } catch {} }
    // Only remove paths whose exclusive create succeeded in this invocation.
    try { if (privateCreated && fs.existsSync(paths.privateKeyPath)) fs.unlinkSync(paths.privateKeyPath); } catch {}
    try { if (publicCreated && fs.existsSync(paths.publicKeyPath)) fs.unlinkSync(paths.publicKeyPath); } catch {}
    if (error instanceof AgentRsaKeyPairError) throw error;
    throw new AgentRsaKeyPairError('AGENT_KEYPAIR_PROVISION_FAILED', 'Could not persist the new Agent RSA keypair.', { cause: error });
  }
}

module.exports = { AgentRsaKeyPairError, loadAgentRsaKeyPair, provisionAgentRsaKeyPair };