const fs = require('fs');
const os = require('os');
const path = require('path');
const { inspectAgentLifecycleLock } = require('../src/agentLifecycleLockDiagnostics');

describe('Agent lifecycle lock diagnostics', () => {
  let tempDir;
  let lockPath;
  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'printgo-agent-lifecycle-diagnostic-'));
    lockPath = path.join(tempDir, '.agent_lifecycle.lock');
  });
  afterEach(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  test('reports no lock without creating any file', () => {
    const result = inspectAgentLifecycleLock({ lockPath });
    expect(result.status).toBe('NO_LOCK');
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  test('reports local PID as present but still requires operator verification', () => {
    const token = 'diagnostic-test-secret-token';
    fs.writeFileSync(lockPath, JSON.stringify({
      version: 1, pid: process.pid, hostname: os.hostname(),
      startedAt: new Date().toISOString(), token
    }));
    const before = fs.readFileSync(lockPath, 'utf8');
    const result = inspectAgentLifecycleLock({ lockPath });
    expect(result.status).toBe('LOCAL_PID_PRESENT_OPERATOR_REVIEW');
    expect(result.pidState).toBe('PRESENT');
    expect(result.owner.pid).toBe(process.pid);
    expect(result.warning).toContain('may have been reused');
    expect(result.automaticRemoval).toBe('NEVER');
    expect(JSON.stringify(result)).not.toContain(token);
    expect(fs.readFileSync(lockPath, 'utf8')).toBe(before);
  });

  test('reports a different owner host as unknown and requires manual review', () => {
    fs.writeFileSync(lockPath, JSON.stringify({
      version: 1, pid: 99999, hostname: 'another-host',
      startedAt: '2026-12-16T00:00:00.000Z', token: 'remote-test-token'
    }));
    const result = inspectAgentLifecycleLock({ lockPath, hostname: os.hostname() });
    expect(result.status).toBe('OWNER_HOST_DIFFERENT');
    expect(result.automaticRemoval).toBe('NEVER');
    expect(fs.existsSync(lockPath)).toBe(true);
  });

  test('reports a missing local PID but never authorizes automatic removal', () => {
    fs.writeFileSync(lockPath, JSON.stringify({
      version: 1, pid: 2147483647, hostname: os.hostname(),
      startedAt: '2026-12-16T00:00:00.000Z', token: 'missing-pid-test-token'
    }));
    const before = fs.readFileSync(lockPath, 'utf8');
    const result = inspectAgentLifecycleLock({ lockPath });
    expect(result.status).toBe('LOCAL_PID_NOT_FOUND_OPERATOR_REVIEW');
    expect(result.pidState).toBe('NOT_FOUND');
    expect(result.automaticRemoval).toBe('NEVER');
    expect(fs.readFileSync(lockPath, 'utf8')).toBe(before);
  });

  test('malformed metadata is rejected without mutating the lock', () => {
    const malformed = '{"version":1,"pid":"not-a-number"}';
    fs.writeFileSync(lockPath, malformed);
    const result = inspectAgentLifecycleLock({ lockPath });
    expect(result.status).toBe('INVALID_LOCK_METADATA');
    expect(fs.readFileSync(lockPath, 'utf8')).toBe(malformed);
  });

  test('malformed JSON is reported without changing the file', () => {
    const malformed = '{not-json';
    fs.writeFileSync(lockPath, malformed);
    const result = inspectAgentLifecycleLock({ lockPath });
    expect(result.status).toBe('INVALID_LOCK_FORMAT');
    expect(fs.readFileSync(lockPath, 'utf8')).toBe(malformed);
  });

  test('oversized lock file is refused before parsing', () => {
    fs.writeFileSync(lockPath, 'x'.repeat(16385));
    const result = inspectAgentLifecycleLock({ lockPath });
    expect(result.status).toBe('INVALID_LOCK_TOO_LARGE');
    expect(fs.statSync(lockPath).size).toBe(16385);
  });
});