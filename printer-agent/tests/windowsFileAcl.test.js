'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  applyStrictWindowsFileAcl,
  verifyStrictWindowsFileAcl
} = require('../src/windowsFileAcl');

const describeWindows = process.platform === 'win32' ? describe : describe.skip;

describeWindows('Strict Windows file ACL integration', () => {
  let tempDir;
  let filePath;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'printgo-file-acl-'));
    filePath = path.join(tempDir, 'protected.bin');
    fs.writeFileSync(filePath, 'test');
  });

  afterEach(() => {
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test('applies and verifies exactly current-user Modify and SYSTEM FullControl', () => {
    const applied = applyStrictWindowsFileAcl(filePath);
    expect(applied.success).toBe(true);
    const verified = verifyStrictWindowsFileAcl(filePath);
    expect(verified.success).toBe(true);
    expect(verified.rules).toHaveLength(2);
    expect(verified.rules.every(rule => rule.Type === 'Allow' && rule.Inherited === false)).toBe(true);
  });

  test('rejects inherited or additional access rules', () => {
    expect(() => verifyStrictWindowsFileAcl(filePath)).toThrow(
      expect.objectContaining({ code: 'ACL_VERIFICATION_FAILED' })
    );
  });
});
