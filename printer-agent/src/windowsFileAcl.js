'use strict';

const cp = require('child_process');

class WindowsFileAclError extends Error {
  constructor(code, message, options = {}) {
    super(message, options);
    this.name = 'WindowsFileAclError';
    this.code = code;
  }
}

// Windows file ACEs normally include Synchronize in addition to the requested file rights.
const SYNCHRONIZE = 1048576;
const USER_MODIFY = 197055 | SYNCHRONIZE;
const SYSTEM_FULL_CONTROL = 2032127 | SYNCHRONIZE;

function encodePowerShellString(value) {
  return Buffer.from(String(value), 'utf16le').toString('base64');
}

function runPowerShell(script, options = {}) {
  const execFileSync = options.execFileSync || cp.execFileSync;
  return execFileSync('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    script
  ], {
    encoding: 'utf8',
    timeout: options.timeout || 30000,
    windowsHide: true,
    maxBuffer: 1024 * 1024
  }).trim();
}

function getAclSnapshot(filePath, options = {}) {
  const encodedPath = encodePowerShellString(filePath);
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "$p = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('" + encodedPath + "'))",
    "$file = New-Object System.IO.FileInfo($p)",
    "$acl = $file.GetAccessControl()",
    "$rules = @($acl.Access | ForEach-Object {",
    "  $sid = $_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value",
    "  [pscustomobject]@{ Sid = $sid; Type = $_.AccessControlType.ToString(); Rights = [int]$_.FileSystemRights; Inherited = [bool]$_.IsInherited }",
    "})",
    "[pscustomobject]@{ Protected = [bool]$acl.AreAccessRulesProtected; Rules = $rules } | ConvertTo-Json -Compress -Depth 4"
  ].join('; ');
  const output = runPowerShell(script, options);
  try {
    const parsed = JSON.parse(output);
    const rules = parsed && parsed.Rules == null ? [] : parsed.Rules;
    return { protected: parsed.Protected === true, rules: Array.isArray(rules) ? rules : [rules] };
  } catch (cause) {
    throw new WindowsFileAclError('ACL_SNAPSHOT_INVALID', 'Windows returned an unreadable ACL snapshot.', { cause });
  }
}

function getCurrentUserSid(options = {}) {
  const output = runPowerShell(
    "[Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
    options
  );
  if (!/^S-\d-\d+(?:-\d+)+$/.test(output)) {
    throw new WindowsFileAclError('ACL_USER_SID_INVALID', 'Could not determine a valid current Windows user SID.');
  }
  return output;
}

function verifyStrictWindowsFileAcl(filePath, options = {}) {
  if (process.platform !== 'win32' && !options.forceWindows) {
    return { success: true, skipped: true, reason: 'NON_WINDOWS' };
  }
  try {
    const userSid = options.userSid || getCurrentUserSid(options);
    const snapshot = getAclSnapshot(filePath, options);
    const systemSid = 'S-1-5-18';
    if (!snapshot.protected || snapshot.rules.length !== 2) {
      throw new WindowsFileAclError('ACL_VERIFICATION_FAILED', 'ACL must be protected from inheritance and contain exactly two access rules.');
    }
    const expected = new Map([
      [userSid, USER_MODIFY],
      [systemSid, SYSTEM_FULL_CONTROL]
    ]);
    for (const rule of snapshot.rules) {
      if (!expected.has(rule.Sid) || rule.Type !== 'Allow' || rule.Inherited || rule.Rights !== expected.get(rule.Sid)) {
        throw new WindowsFileAclError('ACL_VERIFICATION_FAILED', 'ACL contains an unexpected, inherited, denied, or over-privileged access rule.');
      }
      expected.delete(rule.Sid);
    }
    if (expected.size !== 0) {
      throw new WindowsFileAclError('ACL_VERIFICATION_FAILED', 'ACL is missing the current-user or SYSTEM access rule.');
    }
    return { success: true, userSid, systemSid, rules: snapshot.rules };
  } catch (error) {
    if (error instanceof WindowsFileAclError) throw error;
    throw new WindowsFileAclError('ACL_VERIFICATION_FAILED', 'Could not verify restrictive NTFS permissions for ' + filePath + ': ' + error.message, { cause: error });
  }
}

function applyStrictWindowsFileAcl(filePath, options = {}) {
  if (process.platform !== 'win32' && !options.forceWindows) {
    return { success: true, skipped: true, reason: 'NON_WINDOWS' };
  }
  try {
    const encodedPath = encodePowerShellString(filePath);
    const script = [
      "$ErrorActionPreference = 'Stop'",
      "$p = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('" + encodedPath + "'))",
      "$userSid = [Security.Principal.WindowsIdentity]::GetCurrent().User",
      "$systemSid = New-Object Security.Principal.SecurityIdentifier('S-1-5-18')",
      "$acl = New-Object Security.AccessControl.FileSecurity",
      "$acl.SetAccessRuleProtection($true, $false)",
      "$acl.SetOwner($userSid)",
      "$userRule = New-Object Security.AccessControl.FileSystemAccessRule($userSid, [Security.AccessControl.FileSystemRights]::Modify, [Security.AccessControl.AccessControlType]::Allow)",
      "$systemRule = New-Object Security.AccessControl.FileSystemAccessRule($systemSid, [Security.AccessControl.FileSystemRights]::FullControl, [Security.AccessControl.AccessControlType]::Allow)",
      "$acl.AddAccessRule($userRule)",
      "$acl.AddAccessRule($systemRule)",
      "$file = New-Object System.IO.FileInfo($p)",
      "$file.SetAccessControl($acl)"
    ].join('; ');
    runPowerShell(script, options);
    const verified = verifyStrictWindowsFileAcl(filePath, options);
    return { success: true, acl: verified.rules };
  } catch (error) {
    if (error instanceof WindowsFileAclError) throw error;
    throw new WindowsFileAclError('ACL_LOCKDOWN_FAILED', 'Failed to apply restrictive NTFS permissions to ' + filePath + ': ' + error.message, { cause: error });
  }
}

module.exports = {
  WindowsFileAclError,
  applyStrictWindowsFileAcl,
  verifyStrictWindowsFileAcl
};
