'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');

function inspectAgentLifecycleLock(options = {}) {
  const lockPath = options.lockPath || path.join(__dirname, '../data/.agent_lifecycle.lock');
  const localHostname = options.hostname || os.hostname();
  let raw;
  try {
    const stats = fs.statSync(lockPath);
    if (stats.size > 16384) return { status: 'INVALID_LOCK_TOO_LARGE', lockPath, localHostname };
    raw = fs.readFileSync(lockPath, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return { status: 'NO_LOCK', lockPath, localHostname };
    return { status: 'LOCK_READ_FAILED', lockPath, localHostname, errorCode: error && error.code || 'UNKNOWN' };
  }
  let record;
  try { record = JSON.parse(raw); }
  catch { return { status: 'INVALID_LOCK_FORMAT', lockPath, localHostname }; }
  if (!record || record.version !== 1 || !Number.isSafeInteger(record.pid) || record.pid <= 0 ||
      typeof record.hostname !== 'string' || !record.hostname.trim() ||
      typeof record.startedAt !== 'string' || !Number.isFinite(Date.parse(record.startedAt)) ||
      typeof record.token !== 'string' || !record.token.trim()) {
    return { status: 'INVALID_LOCK_METADATA', lockPath, localHostname };
  }
  const owner = { pid: record.pid, hostname: record.hostname, startedAt: record.startedAt };
  if (record.hostname.toLowerCase() !== localHostname.toLowerCase()) {
    return { status: 'OWNER_HOST_DIFFERENT', lockPath, localHostname, owner, automaticRemoval: 'NEVER' };
  }
  let pidState;
  try { process.kill(record.pid, 0); pidState = 'PRESENT'; }
  catch (error) {
    if (error && error.code === 'ESRCH') pidState = 'NOT_FOUND';
    else if (error && error.code === 'EPERM') pidState = 'ACCESS_DENIED';
    else pidState = 'PROBE_FAILED';
  }
  const statusByPidState = {
    PRESENT: 'LOCAL_PID_PRESENT_OPERATOR_REVIEW',
    NOT_FOUND: 'LOCAL_PID_NOT_FOUND_OPERATOR_REVIEW',
    ACCESS_DENIED: 'LOCAL_PID_ACCESS_DENIED_OPERATOR_REVIEW',
    PROBE_FAILED: 'LOCAL_PID_PROBE_FAILED_OPERATOR_REVIEW'
  };
  return {
    status: statusByPidState[pidState], lockPath, localHostname, owner, pidState,
    warning: pidState === 'PRESENT'
      ? 'PID exists, but it may have been reused. Verify process command line and installation path.'
      : 'PID probe does not authorize lock removal. Verify no matching Agent or provisioning process exists.',
    automaticRemoval: 'NEVER'
  };
}
if (require.main === module) {
  const result = inspectAgentLifecycleLock();
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  process.exitCode = result.status === 'NO_LOCK' ? 0 : 2;
}
module.exports = { inspectAgentLifecycleLock };