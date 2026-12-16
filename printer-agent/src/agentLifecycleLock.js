'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
class AgentLifecycleLockError extends Error {
  constructor(code, message, options = {}) {
    super(message, options);
    this.name = 'AgentLifecycleLockError';
    this.code = code;
  }
}
function acquireAgentLifecycleLock(options = {}) {
  const lockPath = options.lockPath || path.join(__dirname, '../data/.agent_lifecycle.lock');
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const token = crypto.randomUUID();
  const metadata = { version: 1, pid: process.pid, hostname: os.hostname(), startedAt: new Date().toISOString(), token };
  let fd = null;
  let created = false;
  try {
    fd = fs.openSync(lockPath, 'wx', 0o600);
    created = true;
    fs.writeSync(fd, JSON.stringify(metadata), 0, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
  } catch (cause) {
    if (fd !== null) { try { fs.closeSync(fd); } catch {} }
    if (created) { try { fs.unlinkSync(lockPath); } catch {} }
    if (cause && cause.code === 'EEXIST') {
      let owner = 'owner metadata unavailable';
      try {
        const current = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
        owner = 'pid=' + (current.pid || 'unknown') + ', host=' + (current.hostname || 'unknown') + ', startedAt=' + (current.startedAt || 'unknown');
      } catch {}
      throw new AgentLifecycleLockError('AGENT_LIFECYCLE_LOCKED', 'Agent lifecycle already active (' + owner + '). Lock not removed automatically: ' + lockPath, { cause });
    }
    throw new AgentLifecycleLockError('AGENT_LIFECYCLE_LOCK_FAILED', 'Could not acquire lifecycle lock at ' + lockPath + ': ' + (cause && cause.message || String(cause)), { cause });
  }
  let released = false;
  return function releaseAgentLifecycleLock() {
    if (released) return false;
    let current;
    try { current = JSON.parse(fs.readFileSync(lockPath, 'utf8')); }
    catch (cause) {
      throw new AgentLifecycleLockError('AGENT_LIFECYCLE_LOCK_OWNERSHIP_LOST', 'Cannot verify lock ownership; refusing removal: ' + lockPath, { cause });
    }
    if (current.token !== token) {
      throw new AgentLifecycleLockError('AGENT_LIFECYCLE_LOCK_OWNERSHIP_LOST', 'Lock ownership changed; refusing to remove another process lock: ' + lockPath);
    }
    fs.unlinkSync(lockPath);
    released = true;
    return true;
  };
}
module.exports = { AgentLifecycleLockError, acquireAgentLifecycleLock };