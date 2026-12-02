'use strict';

// Cross-platform test double for the Windows DPAPI provider contract.
// This is test-only; production code continues to reject non-Windows DPAPI.
const crypto = require('crypto');

const deriveTestKey = (entropy) =>
  crypto.createHash('sha256')
    .update('PRINTGO_TEST_ONLY_DPAPI_PROVIDER:')
    .update(entropy)
    .digest();

module.exports = Object.freeze({
  protect(plainBuffer, entropyBuffer) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', deriveTestKey(entropyBuffer), iv);
    const ciphertext = Buffer.concat([cipher.update(plainBuffer), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([iv, tag, ciphertext]);
  },

  unprotect(protectedBuffer, entropyBuffer) {
    if (!Buffer.isBuffer(protectedBuffer) || protectedBuffer.length < 28) {
      throw new Error('Invalid test-only protected envelope.');
    }
    const iv = protectedBuffer.subarray(0, 12);
    const tag = protectedBuffer.subarray(12, 28);
    const ciphertext = protectedBuffer.subarray(28);
    const decipher = crypto.createDecipheriv('aes-256-gcm', deriveTestKey(entropyBuffer), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  }
});
