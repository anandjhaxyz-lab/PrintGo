const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { acquireAgentLifecycleLock } = require('../src/agentLifecycleLock');

describe('Agent lifecycle lock', () => {
  let tempDir;
  let lockPath;
  const modulePath = require.resolve('../src/agentLifecycleLock');

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'printgo-agent-lifecycle-lock-'));
    lockPath = path.join(tempDir, '.agent_lifecycle.lock');
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function runContenderProcess() {
    const script = [
      "try {",
      "  require(process.argv[2]).acquireAgentLifecycleLock({ lockPath: process.argv[1] });",
      "  process.stdout.write('UNEXPECTED_ACQUIRED');",
      "  process.exit(0);",
      "} catch (error) {",
      "  process.stdout.write(error.code || 'UNKNOWN_ERROR');",
      "  process.exit(error.code === 'AGENT_LIFECYCLE_LOCKED' ? 23 : 24);",
      "}"
    ].join(' ');
    return spawnSync(process.execPath, ['-e', script, lockPath, modulePath], {
      encoding: 'utf8',
      timeout: 7000
    });
  }

  test('only one process can own the lifecycle lock at a time', () => {
    const release = acquireAgentLifecycleLock({ lockPath });
    expect(fs.existsSync(lockPath)).toBe(true);

    const blocked = runContenderProcess();
    expect(blocked.status).toBe(23);
    expect(blocked.stdout).toContain('AGENT_LIFECYCLE_LOCKED');

    expect(release()).toBe(true);
    expect(fs.existsSync(lockPath)).toBe(false);

    const releaseAgain = acquireAgentLifecycleLock({ lockPath });
    expect(fs.existsSync(lockPath)).toBe(true);
    releaseAgain();
  });

  test('a pre-existing stale or malformed lock is never auto-removed', () => {
    const stale = JSON.stringify({
      version: 1,
      pid: 987654,
      hostname: 'offline-host',
      startedAt: '2026-01-01T00:00:00.000Z',
      token: 'stale-owner-token'
    });
    fs.writeFileSync(lockPath, stale, { encoding: 'utf8', flag: 'wx' });

    let blockedError;
    try { acquireAgentLifecycleLock({ lockPath }); } catch (error) { blockedError = error; }
    expect(blockedError).toBeDefined();
    expect(blockedError.code).toBe('AGENT_LIFECYCLE_LOCKED');
    expect(fs.readFileSync(lockPath, 'utf8')).toBe(stale);
  });

  test('release refuses to remove a lock whose ownership token changed', () => {
    const release = acquireAgentLifecycleLock({ lockPath });
    const replacement = JSON.stringify({
      version: 1,
      pid: 123,
      hostname: 'replacement-owner',
      startedAt: new Date().toISOString(),
      token: 'different-token'
    });
    fs.unlinkSync(lockPath);
    fs.writeFileSync(lockPath, replacement, { encoding: 'utf8', flag: 'wx' });

    expect(release).toThrow('Lock ownership changed');
    expect(fs.readFileSync(lockPath, 'utf8')).toBe(replacement);
  });

  test('separate Node process cannot acquire a lock held by another process', () => {
    const release = acquireAgentLifecycleLock({ lockPath });
    const blocked = runContenderProcess();

    expect(blocked.error).toBeUndefined();
    expect(blocked.status).toBe(23);
    expect(blocked.stdout).toContain('AGENT_LIFECYCLE_LOCKED');
    expect(fs.existsSync(lockPath)).toBe(true);
    release();
  });

  test('abrupt child exit leaves a stale lock and future processes fail closed', () => {
    const holderScript = [
      "require(process.argv[2]).acquireAgentLifecycleLock({ lockPath: process.argv[1] });",
      "process.stdout.write('LOCK_HELD');",
      "process.exit(0);"
    ].join(' ');
    const holder = spawnSync(process.execPath, ['-e', holderScript, lockPath, modulePath], {
      encoding: 'utf8',
      timeout: 7000
    });

    expect(holder.error).toBeUndefined();
    expect(holder.status).toBe(0);
    expect(holder.stdout).toContain('LOCK_HELD');
    expect(fs.existsSync(lockPath)).toBe(true);

    const staleContents = fs.readFileSync(lockPath, 'utf8');
    const blocked = runContenderProcess();
    expect(blocked.status).toBe(23);
    expect(blocked.stdout).toContain('AGENT_LIFECYCLE_LOCKED');
    expect(fs.readFileSync(lockPath, 'utf8')).toBe(staleContents);
  });
});