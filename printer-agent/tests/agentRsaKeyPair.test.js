'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const {
  AgentRsaKeyPairError,
  loadAgentRsaKeyPair,
  provisionAgentRsaKeyPair
} = require('../src/agentRsaKeyPair');
const { applyStrictWindowsFileAcl } = require('../src/windowsFileAcl');

describe('Agent E2EE RSA keypair provisioning and validation', () => {
  let tempDir;
  let keysDir;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-rsa-keypair-'));
    keysDir = path.join(tempDir, 'keys');
  });

  afterEach(() => {
    if (tempDir && fs.existsSync(tempDir)) fs.rmSync(tempDir, { recursive: true, force: true });
  });

  test('fresh provisioning creates one valid matching RSA keypair', () => {
    const result = provisionAgentRsaKeyPair({ keysDir });
    expect(result.created).toBe(true);
    expect(fs.existsSync(path.join(keysDir, 'public.pem'))).toBe(true);
    expect(fs.existsSync(path.join(keysDir, 'private.pem'))).toBe(true);
    const loaded = loadAgentRsaKeyPair({ keysDir });
    expect(loaded.created).toBe(false);
    expect(crypto.createPublicKey(loaded.publicKeyPem).asymmetricKeyType).toBe('rsa');
    expect(crypto.createPrivateKey(loaded.privateKeyPem).asymmetricKeyType).toBe('rsa');
  });

  test('runtime loading refuses when both files are missing', () => {
    expect(() => loadAgentRsaKeyPair({ keysDir })).toThrow(
      expect.objectContaining({ code: 'AGENT_KEYPAIR_MISSING' })
    );
    expect(fs.existsSync(keysDir)).toBe(false);
  });

  test.each([
    ['public.pem'],
    ['private.pem']
  ])('runtime loading refuses when only %s exists', (existingFile) => {
    fs.mkdirSync(keysDir, { recursive: true });
    fs.writeFileSync(path.join(keysDir, existingFile), 'existing-placeholder');
    expect(() => loadAgentRsaKeyPair({ keysDir })).toThrow(
      expect.objectContaining({ code: 'AGENT_KEYPAIR_MISSING' })
    );
    expect(fs.readFileSync(path.join(keysDir, existingFile), 'utf8')).toBe('existing-placeholder');
  });

  test('fresh provisioner refuses to complete an incomplete pair without overwriting it', () => {
    fs.mkdirSync(keysDir, { recursive: true });
    const existingPath = path.join(keysDir, 'private.pem');
    fs.writeFileSync(existingPath, 'preserve-this-private-file');
    expect(() => provisionAgentRsaKeyPair({ keysDir })).toThrow(
      expect.objectContaining({ code: 'AGENT_KEYPAIR_INCOMPLETE' })
    );
    expect(fs.readFileSync(existingPath, 'utf8')).toBe('preserve-this-private-file');
    expect(fs.existsSync(path.join(keysDir, 'public.pem'))).toBe(false);
  });

  test('runtime loading refuses empty or malformed PEM contents', () => {
    fs.mkdirSync(keysDir, { recursive: true });
    fs.writeFileSync(path.join(keysDir, 'public.pem'), '');
    const privateKeyPath = path.join(keysDir, 'private.pem');
    fs.writeFileSync(privateKeyPath, 'not-a-private-key');
    applyStrictWindowsFileAcl(privateKeyPath);
    expect(() => loadAgentRsaKeyPair({ keysDir })).toThrow(
      expect.objectContaining({ code: 'AGENT_KEYPAIR_INVALID' })
    );
  });

  test('runtime loading refuses a valid but mismatched RSA pair', () => {
    fs.mkdirSync(keysDir, { recursive: true });
    const one = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
    });
    const two = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
    });
    fs.writeFileSync(path.join(keysDir, 'public.pem'), one.publicKey);
    const privateKeyPath = path.join(keysDir, 'private.pem');
    fs.writeFileSync(privateKeyPath, two.privateKey);
    applyStrictWindowsFileAcl(privateKeyPath);
    expect(() => loadAgentRsaKeyPair({ keysDir })).toThrow(
      expect.objectContaining({ code: 'AGENT_KEYPAIR_INVALID' })
    );
  });

  test('runtime loading refuses a non-RSA asymmetric keypair', () => {
    fs.mkdirSync(keysDir, { recursive: true });
    const pair = crypto.generateKeyPairSync('ec', {
      namedCurve: 'prime256v1',
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
    });
    fs.writeFileSync(path.join(keysDir, 'public.pem'), pair.publicKey);
    const privateKeyPath = path.join(keysDir, 'private.pem');
    fs.writeFileSync(privateKeyPath, pair.privateKey);
    applyStrictWindowsFileAcl(privateKeyPath);
    expect(() => loadAgentRsaKeyPair({ keysDir })).toThrow(
      expect.objectContaining({ code: 'AGENT_KEYPAIR_INVALID' })
    );
  });

  test('provisioner preserves an already valid pair rather than rotating it', () => {
    const first = provisionAgentRsaKeyPair({ keysDir });
    const publicBefore = fs.readFileSync(path.join(keysDir, 'public.pem'));
    const privateBefore = fs.readFileSync(path.join(keysDir, 'private.pem'));
    const second = provisionAgentRsaKeyPair({ keysDir });
    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(fs.readFileSync(path.join(keysDir, 'public.pem')).equals(publicBefore)).toBe(true);
    expect(fs.readFileSync(path.join(keysDir, 'private.pem')).equals(privateBefore)).toBe(true);
  });

  test('provisioner removes a newly-created partial key file when its write fails', () => {
    const originalWriteFileSync = fs.writeFileSync.bind(fs);
    const writeSpy = jest.spyOn(fs, 'writeFileSync').mockImplementation((file, data, options) => {
      if (typeof file === 'number') {
        fs.writeSync(file, 'partial-test-key');
        throw new Error('INJECTED_PARTIAL_RSA_KEY_WRITE');
      }
      return originalWriteFileSync(file, data, options);
    });

    try {
      expect(() => provisionAgentRsaKeyPair({ keysDir })).toThrow(
        expect.objectContaining({ code: 'AGENT_KEYPAIR_PROVISION_FAILED' })
      );
      expect(fs.existsSync(path.join(keysDir, 'public.pem'))).toBe(false);
      expect(fs.existsSync(path.join(keysDir, 'private.pem'))).toBe(false);
    } finally {
      writeSpy.mockRestore();
    }
  });
});

const isWindows = process.platform === 'win32';
(isWindows ? describe : describe.skip)('Agent RSA private-key NTFS ACL integration', () => {
  let tempDir;
  let keysDir;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-rsa-acl-'));
    keysDir = path.join(tempDir, 'keys');
  });

  afterEach(() => {
    if (tempDir && fs.existsSync(tempDir)) fs.rmSync(tempDir, { recursive: true, force: true });
  });

  test('fresh provisioning applies restrictive ACL and runtime verifies it', () => {
    const result = provisionAgentRsaKeyPair({ keysDir });
    expect(result.created).toBe(true);
    const { verifyStrictWindowsFileAcl } = require('../src/windowsFileAcl');
    const acl = verifyStrictWindowsFileAcl(path.join(keysDir, 'private.pem'));
    expect(acl.success).toBe(true);
    expect(acl.rules).toHaveLength(2);
    expect(acl.rules.map(rule => rule.Sid).sort()).toEqual([acl.userSid, 'S-1-5-18'].sort());
    expect(loadAgentRsaKeyPair({ keysDir }).created).toBe(false);
  });

  test('runtime rejects an existing private key with inherited default permissions', () => {
    fs.mkdirSync(keysDir, { recursive: true });
    const pair = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
    });
    fs.writeFileSync(path.join(keysDir, 'public.pem'), pair.publicKey);
    fs.writeFileSync(path.join(keysDir, 'private.pem'), pair.privateKey);
    expect(() => loadAgentRsaKeyPair({ keysDir })).toThrow(
      expect.objectContaining({ code: 'AGENT_PRIVATE_KEY_ACL_INVALID' })
    );
  });
});
