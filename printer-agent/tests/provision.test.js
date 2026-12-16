const fs = require('fs');
const path = require('path');
const { runProvisioning } = require('../src/provision');
const JobJournal = require('../src/journal');

const testDpapiProvider = require('./helpers/testDpapiProvider');
const runProvisioningForTest = (options = {}) => runProvisioning({
  ...options,
  dpapiProvider: testDpapiProvider
});
const createTestJournal = (journalPath, options = {}) => new JobJournal(journalPath, {
  ...options,
  dpapiProvider: testDpapiProvider
});


describe('Printer Agent Provisioning & Lifecycle Matrix', () => {
  const sandboxDir = path.join(__dirname, 'sandbox_provision');
  const dataDir = path.join(sandboxDir, 'data');
  const keysDir = path.join(sandboxDir, 'keys');
  const journalPath = path.join(dataDir, 'jobs.journal.json');
  const markerPath = path.join(dataDir, '.installation_marker');
  const origMachineKey = process.env.MACHINE_KEY;

  beforeAll(() => {
    process.env.MACHINE_KEY = 'test-suite-provision-machine-key';
  });

  afterAll(() => {
    if (origMachineKey !== undefined) {
      process.env.MACHINE_KEY = origMachineKey;
    } else {
      delete process.env.MACHINE_KEY;
    }
  });

  beforeEach(() => {
    if (fs.existsSync(sandboxDir)) {
      fs.rmSync(sandboxDir, { recursive: true, force: true });
    }
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(keysDir, { recursive: true });
  });

  afterEach(() => {
    if (fs.existsSync(sandboxDir)) {
      fs.rmSync(sandboxDir, { recursive: true, force: true });
    }
    jest.restoreAllMocks();
  });

  // 1. Genuine fresh installation
  test('1. Genuine fresh installation creates valid marker and initial journal', () => {
    const res = runProvisioningForTest({ dataDir, keysDir, checkKeys: false });
    expect(res.success).toBe(true);
    expect(res.code).toBe('FRESH_PROVISIONED');
    expect(fs.existsSync(markerPath)).toBe(true);
    expect(fs.existsSync(journalPath)).toBe(true);
    expect(fs.existsSync(path.join(dataDir, '.fresh_provisioning_in_progress'))).toBe(false);
    const rsaKeys = require('../src/agentRsaKeyPair').loadAgentRsaKeyPair({ keysDir });
    expect(rsaKeys.created).toBe(false);
    expect(fs.existsSync(path.join(keysDir, 'public.pem'))).toBe(true);
    expect(fs.existsSync(path.join(keysDir, 'private.pem'))).toBe(true);

    const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    expect(marker.installationId).toBeDefined();
    expect(marker.provisionedAt).toBeDefined();
    expect(marker.schemaVersion).toBe(1);

    const journal = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
    expect(journal.version).toBe(2);
    expect(journal.jobs).toEqual({});
  });

  test('Fresh-only RSA provisioning refuses to recreate a missing key on an existing installation', () => {
    const initial = runProvisioningForTest({ dataDir, keysDir, checkKeys: false });
    expect(initial.success).toBe(true);
    const publicKeyPath = path.join(keysDir, 'public.pem');
    const privateKeyPath = path.join(keysDir, 'private.pem');
    const privateBefore = fs.readFileSync(privateKeyPath);
    fs.unlinkSync(publicKeyPath);

    const retry = runProvisioningForTest({ dataDir, keysDir, checkKeys: false });
    expect(retry.success).toBe(false);
    expect(retry.code).toBe('ALREADY_PROVISIONED');
    expect(fs.existsSync(publicKeyPath)).toBe(false);
    expect(fs.readFileSync(privateKeyPath).equals(privateBefore)).toBe(true);
  });
  test('Fresh provisioning failure after RSA creation preserves keys and blocks unsafe retry', () => {
    const journalSecretModule = require('../src/journalSecret');
    const publicKeyPath = path.join(keysDir, 'public.pem');
    const privateKeyPath = path.join(keysDir, 'private.pem');
    const secretPath = path.join(dataDir, '.journal_secret');
    const injectSecretFailure = jest.spyOn(journalSecretModule, 'provisionSecret')
      .mockImplementation(() => { throw new Error('INJECTED_SECRET_FAILURE'); });

    const failed = runProvisioningForTest({ dataDir, keysDir });
    expect(injectSecretFailure).toHaveBeenCalledTimes(1);
    expect(failed.success).toBe(false);
    expect(failed.code).toBe('PROVISION_FAILED');
    expect(fs.existsSync(publicKeyPath)).toBe(true);
    expect(fs.existsSync(privateKeyPath)).toBe(true);
    expect(fs.existsSync(markerPath)).toBe(true);
    expect(fs.existsSync(secretPath)).toBe(false);
    expect(fs.existsSync(journalPath)).toBe(false);
    const statePath = path.join(dataDir, '.fresh_provisioning_in_progress');
    expect(fs.existsSync(statePath)).toBe(true);

    const publicBefore = fs.readFileSync(publicKeyPath);
    const privateBefore = fs.readFileSync(privateKeyPath);
    const retry = runProvisioningForTest({ dataDir, keysDir });
    expect(retry.code).toBe('EXISTING_INSTALL_MISSING_JOURNAL');
    expect(fs.readFileSync(publicKeyPath).equals(publicBefore)).toBe(true);
    expect(fs.readFileSync(privateKeyPath).equals(privateBefore)).toBe(true);

    injectSecretFailure.mockRestore();
    const resumed = runProvisioningForTest({ dataDir, keysDir, args: ['--resume-fresh-provisioning'] });
    expect(resumed.success).toBe(true);
    expect(resumed.code).toBe('FRESH_PROVISIONING_RESUMED');
    expect(fs.existsSync(statePath)).toBe(false);
    expect(fs.readFileSync(publicKeyPath).equals(publicBefore)).toBe(true);
    expect(fs.readFileSync(privateKeyPath).equals(privateBefore)).toBe(true);
  });

  test('Fresh provisioning failure during installation identity key step preserves RSA identity', () => {
    const installationKeyModule = require('../src/installationKey');
    const publicKeyPath = path.join(keysDir, 'public.pem');
    const privateKeyPath = path.join(keysDir, 'private.pem');
    const injectInstallationKeyFailure = jest.spyOn(installationKeyModule, 'provisionInstallationKey')
      .mockImplementation(() => { throw new Error('INJECTED_INSTALLATION_KEY_FAILURE'); });

    const failed = runProvisioningForTest({ dataDir, keysDir });
    expect(injectInstallationKeyFailure).toHaveBeenCalledTimes(1);
    expect(failed.success).toBe(false);
    expect(failed.code).toBe('PROVISION_FAILED');
    expect(fs.existsSync(publicKeyPath)).toBe(true);
    expect(fs.existsSync(privateKeyPath)).toBe(true);
    expect(fs.existsSync(markerPath)).toBe(true);
    expect(fs.existsSync(path.join(dataDir, '.journal_secret'))).toBe(true);
    expect(fs.existsSync(journalPath)).toBe(false);
    const statePath = path.join(dataDir, '.fresh_provisioning_in_progress');
    expect(fs.existsSync(statePath)).toBe(true);

    const publicBefore = fs.readFileSync(publicKeyPath);
    const privateBefore = fs.readFileSync(privateKeyPath);
    const retry = runProvisioningForTest({ dataDir, keysDir });
    expect(retry.code).toBe('EXISTING_INSTALL_MISSING_JOURNAL');
    expect(fs.readFileSync(publicKeyPath).equals(publicBefore)).toBe(true);
    expect(fs.readFileSync(privateKeyPath).equals(privateBefore)).toBe(true);

    jest.restoreAllMocks();
    const resumed = runProvisioningForTest({ dataDir, keysDir, args: ['--resume-fresh-provisioning'] });
    expect(resumed.success).toBe(true);
    expect(resumed.code).toBe('FRESH_PROVISIONING_RESUMED');
    expect(fs.existsSync(statePath)).toBe(false);
    expect(fs.readFileSync(publicKeyPath).equals(publicBefore)).toBe(true);
    expect(fs.readFileSync(privateKeyPath).equals(privateBefore)).toBe(true);
  });

  test('Fresh provisioning journal persistence failure preserves RSA identity and fails closed on retry', () => {
    const installationKeyModule = require('../src/installationKey');
    const publicKeyPath = path.join(keysDir, 'public.pem');
    const privateKeyPath = path.join(keysDir, 'private.pem');
    jest.spyOn(installationKeyModule, 'provisionInstallationKey').mockReturnValue({ success: true });
    jest.spyOn(JobJournal.prototype, 'save').mockImplementation(() => {
      throw new Error('INJECTED_JOURNAL_SAVE_FAILURE');
    });

    expect(() => runProvisioningForTest({ dataDir, keysDir })).toThrow('INJECTED_JOURNAL_SAVE_FAILURE');
    expect(fs.existsSync(publicKeyPath)).toBe(true);
    expect(fs.existsSync(privateKeyPath)).toBe(true);
    expect(fs.existsSync(markerPath)).toBe(true);
    expect(fs.existsSync(path.join(dataDir, '.journal_secret'))).toBe(true);
    expect(fs.existsSync(journalPath)).toBe(false);
    const statePath = path.join(dataDir, '.fresh_provisioning_in_progress');
    expect(fs.existsSync(statePath)).toBe(true);

    const publicBefore = fs.readFileSync(publicKeyPath);
    const privateBefore = fs.readFileSync(privateKeyPath);
    const retry = runProvisioningForTest({ dataDir, keysDir });
    expect(retry.code).toBe('EXISTING_INSTALL_MISSING_JOURNAL');
    expect(fs.readFileSync(publicKeyPath).equals(publicBefore)).toBe(true);
    expect(fs.readFileSync(privateKeyPath).equals(privateBefore)).toBe(true);

    jest.restoreAllMocks();
    const resumed = runProvisioningForTest({ dataDir, keysDir, args: ['--resume-fresh-provisioning'] });
    expect(resumed.success).toBe(true);
    expect(resumed.code).toBe('FRESH_PROVISIONING_RESUMED');
    expect(fs.existsSync(statePath)).toBe(false);
    expect(fs.readFileSync(publicKeyPath).equals(publicBefore)).toBe(true);
    expect(fs.readFileSync(privateKeyPath).equals(privateBefore)).toBe(true);
  });
  test('Resume refuses an existing installation without a signed in-progress marker', () => {
    fs.writeFileSync(markerPath, JSON.stringify({ installationId: 'existing-customer-install' }));
    fs.writeFileSync(journalPath, JSON.stringify({
      version: 2,
      jobs: { existing_job: { jobId: 'existing_job', state: 'RECEIVED' } }
    }));

    const before = fs.readFileSync(journalPath);
    const result = runProvisioningForTest({
      dataDir,
      keysDir,
      args: ['--resume-fresh-provisioning']
    });

    expect(result.success).toBe(false);
    expect(result.code).toBe('FRESH_PROVISIONING_RESUME_FAILED');
    expect(fs.readFileSync(journalPath).equals(before)).toBe(true);
    expect(fs.existsSync(path.join(keysDir, 'public.pem'))).toBe(false);
    expect(fs.existsSync(path.join(keysDir, 'private.pem'))).toBe(false);
  });
  test('Recovery refuses a tampered fresh-provisioning integrity marker without changing keys', () => {
    const journalSecretModule = require('../src/journalSecret');
    const injection = jest.spyOn(journalSecretModule, 'provisionSecret')
      .mockImplementation(() => { throw new Error('INJECTED_SECRET_FAILURE'); });
    const failed = runProvisioningForTest({ dataDir, keysDir });
    expect(failed.success).toBe(false);
    injection.mockRestore();

    const publicKeyPath = path.join(keysDir, 'public.pem');
    const privateKeyPath = path.join(keysDir, 'private.pem');
    const statePath = path.join(dataDir, '.fresh_provisioning_in_progress');
    const publicBefore = fs.readFileSync(publicKeyPath);
    const privateBefore = fs.readFileSync(privateKeyPath);
    const record = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    record.signature = '0'.repeat(64);
    fs.writeFileSync(statePath, JSON.stringify(record));

    const resumed = runProvisioningForTest({ dataDir, keysDir, args: ['--resume-fresh-provisioning'] });
    expect(resumed.success).toBe(false);
    expect(resumed.code).toBe('FRESH_PROVISIONING_RESUME_FAILED');
    expect(fs.existsSync(statePath)).toBe(true);
    expect(fs.readFileSync(publicKeyPath).equals(publicBefore)).toBe(true);
    expect(fs.readFileSync(privateKeyPath).equals(privateBefore)).toBe(true);
  });

  test('Recovery refuses a partial installation identity keypair without deleting or replacing it', () => {
    const installationKeyModule = require('../src/installationKey');
    const privateIdentityPath = path.join(dataDir, '.installation_key.enc');
    const publicIdentityPath = path.join(dataDir, 'installation_key.pub');
    const partialBytes = Buffer.from('intentionally partial test artifact');
    const injection = jest.spyOn(installationKeyModule, 'provisionInstallationKey')
      .mockImplementation((options) => {
        fs.writeFileSync(options.privateKeyPath, partialBytes);
        throw new Error('INJECTED_PARTIAL_INSTALLATION_KEYPAIR');
      });

    const failed = runProvisioningForTest({ dataDir, keysDir });
    expect(failed.success).toBe(false);
    expect(fs.readFileSync(privateIdentityPath).equals(partialBytes)).toBe(true);
    expect(fs.existsSync(publicIdentityPath)).toBe(false);
    injection.mockRestore();

    const privateBefore = fs.readFileSync(privateIdentityPath);
    const publicRsaPath = path.join(keysDir, 'public.pem');
    const privateRsaPath = path.join(keysDir, 'private.pem');
    const publicRsaBefore = fs.readFileSync(publicRsaPath);
    const privateRsaBefore = fs.readFileSync(privateRsaPath);

    const resumed = runProvisioningForTest({ dataDir, keysDir, args: ['--resume-fresh-provisioning'] });
    expect(resumed.success).toBe(false);
    expect(resumed.code).toBe('FRESH_PROVISIONING_RESUME_FAILED');
    expect(fs.readFileSync(privateIdentityPath).equals(privateBefore)).toBe(true);
    expect(fs.existsSync(publicIdentityPath)).toBe(false);
    expect(fs.readFileSync(publicRsaPath).equals(publicRsaBefore)).toBe(true);
    expect(fs.readFileSync(privateRsaPath).equals(privateRsaBefore)).toBe(true);
    expect(fs.existsSync(path.join(dataDir, '.fresh_provisioning_in_progress'))).toBe(true);
  });
  test('Provisioning refuses while the Agent owns the shared lifecycle lock', () => {
    const { acquireAgentLifecycleLock } = require('../src/agentLifecycleLock');
    const lockPath = path.join(dataDir, '.agent_lifecycle.lock');
    const releaseAgent = acquireAgentLifecycleLock({ lockPath });
    const result = runProvisioningForTest({ dataDir, keysDir });
    expect(result.success).toBe(false);
    expect(result.code).toBe('AGENT_LIFECYCLE_LOCKED');
    expect(fs.existsSync(markerPath)).toBe(false);
    expect(fs.existsSync(journalPath)).toBe(false);
    expect(fs.existsSync(path.join(keysDir, 'public.pem'))).toBe(false);
    expect(fs.existsSync(path.join(keysDir, 'private.pem'))).toBe(false);
    expect(fs.existsSync(lockPath)).toBe(true);
    releaseAgent();
    const retry = runProvisioningForTest({ dataDir, keysDir });
    expect(retry.success).toBe(true);
    expect(retry.code).toBe('FRESH_PROVISIONED');
  });
  // 2. Existing machine with missing marker
  test('2. Existing machine with missing marker refuses normal provisioning and protects data', () => {
    // Journal exists with history, but marker was lost/deleted
    fs.writeFileSync(journalPath, JSON.stringify({ version: 1, jobs: { job_unanchored: { state: 'RECEIVED' } } }));

    const res = runProvisioningForTest({ dataDir, keysDir, checkKeys: false });
    expect(res.success).toBe(false);
    expect(res.code).toBe('JOURNAL_EXISTS_UNANCHORED');

    // Customer job remains intact
    const content = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
    expect(content.jobs.job_unanchored).toBeDefined();
    expect(content.jobs.job_unanchored.state).toBe('RECEIVED');
  });

  // 3. Existing machine with missing journal
  test('3. Existing machine with missing journal fails closed and blocks normal provisioning', () => {
    // Marker exists (or keys exist), but journal is deleted
    fs.writeFileSync(markerPath, JSON.stringify({ installationId: 'existing-uuid-missing-j' }));

    const res = runProvisioningForTest({ dataDir, keysDir, checkKeys: false });
    expect(res.success).toBe(false);
    expect(res.code).toBe('EXISTING_INSTALL_MISSING_JOURNAL');
    expect(fs.existsSync(journalPath)).toBe(false);

    // Normal agent startup also fails closed
    const agentJournal = createTestJournal(journalPath, { markerPath, keysDir, checkKeys: false });
    expect(agentJournal.isCorrupted).toBe(true);
    expect(agentJournal.corruptionReason).toContain('Existing installation detected, but journal file is missing');
  });

  // 4. Existing machine with missing private key
  const testWindowsOnly = process.platform === 'win32' ? test : test.skip;
  testWindowsOnly('4. Existing machine with missing private key maintains journal integrity and backfills keys on startup', () => {
    // Machine has valid marker, secret and journal, but keys/private.pem was not generated yet
    const journalSecret = require('../src/journalSecret');
    const secretPath = path.join(dataDir, '.journal_secret');
    journalSecret.provisionSecret({
      secretPath,
      installationId: 'existing-uuid-nokey',
      machineKey: 'test-suite-provision-machine-key',
      dpapiProvider: testDpapiProvider
    });
    fs.writeFileSync(markerPath, JSON.stringify({
      installationId: 'existing-uuid-nokey',
      schemaVersion: 1,
      securityContext: {
        userSid: journalSecret.getCurrentWindowsSid(),
        userName: process.env.USERNAME
      }
    }));
    fs.writeFileSync(journalPath, JSON.stringify({ version: 1, jobs: { job_p1: { state: 'PRINTING' } } }));

    // Provisioning is safely refused because valid installation is already active
    const res = runProvisioningForTest({ dataDir, keysDir, checkKeys: true });
    expect(res.success).toBe(false);
    expect(res.code).toBe('ALREADY_PROVISIONED');

    // Normal agent startup loads the journal successfully
    const agentJournal = createTestJournal(journalPath, { markerPath, keysDir, checkKeys: true });
    expect(agentJournal.isCorrupted).toBe(false);
    expect(agentJournal.getJob('job_p1').state).toBe('PRINTING');
  });

  // 5. All identity anchors missing (unprovisioned machine on normal startup)
  test('5. All identity anchors missing fails closed on normal startup with 0 files created', () => {
    // Both marker and journal missing, normal startup (isProvisioning = false)
    const agentJournal = createTestJournal(journalPath, { markerPath, keysDir, checkKeys: false, isProvisioning: false });
    expect(agentJournal.isCorrupted).toBe(true);
    expect(agentJournal.corruptionReason).toContain('Unprovisioned installation');
    expect(fs.existsSync(markerPath)).toBe(false);
    expect(fs.existsSync(journalPath)).toBe(false);
  });

  // 6. Existing installation with outstanding job history
  test('6. Existing installation with outstanding job history is protected from repeated normal provisioning', () => {
    // Step 1: Initial fresh provision
    runProvisioningForTest({ dataDir, keysDir, checkKeys: false });
    const initialMarker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));

    // Step 2: Record outstanding jobs in various states
    const j = createTestJournal(journalPath, { markerPath, keysDir, checkKeys: false });
    j.recordReceived('job_hist_1', { doc: 'doc1.pdf' });
    j.recordDispatchIntent('job_hist_2', { printer: 'Epson' });

    // Step 3: Run normal provisioning again
    const res = runProvisioningForTest({ dataDir, keysDir, checkKeys: false });
    expect(res.success).toBe(false);
    expect(res.code).toBe('ALREADY_PROVISIONED');

    // Verification: Job history preserved intact
    const afterMarker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    expect(afterMarker.installationId).toBe(initialMarker.installationId);
    const afterJournal = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
    expect(afterJournal.jobs.job_hist_1.state).toBe('RECEIVED');
    expect(afterJournal.jobs.job_hist_2.state).toBe('DISPATCH_INTENT');
  });

  // 7. Normal OTA restart
  test('7. Normal OTA process restart preserves existing journal and marker intact', () => {
    // Pre-populate journal with job in progress
    runProvisioningForTest({ dataDir, keysDir, checkKeys: false });
    const j1 = createTestJournal(journalPath, { markerPath, keysDir, checkKeys: false });
    j1.recordReceived('job_ota_1', { doc: 'ota.pdf' });
    j1.recordDispatchIntent('job_ota_1', { printer: 'Epson' });

    const markerBefore = JSON.parse(fs.readFileSync(markerPath, 'utf8'));

    // Simulate OTA update: git pull, npm install, pm2 restart PrintGo_Agent
    // The restarted process instantiates JobJournal normally without any provisioning flags:
    const jRestarted = createTestJournal(journalPath, { markerPath, keysDir, checkKeys: false });
    expect(jRestarted.isCorrupted).toBe(false);
    expect(jRestarted.isExistingInstallation()).toBe(true);

    const markerAfter = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    expect(markerAfter.installationId).toBe(markerBefore.installationId);

    const activeJob = jRestarted.getJob('job_ota_1');
    expect(activeJob).toBeDefined();
    expect(activeJob.state).toBe('DISPATCH_INTENT');
  });

  // 8. Unauthorized force-reprovision
  test('8. Unauthorized force-reprovision (casual --force, direct CLI, or bypass) is strictly rejected', () => {
    // 8A: Casual '--force' rejected
    const resA = runProvisioningForTest({ dataDir, keysDir, checkKeys: false, args: ['--force'] });
    expect(resA.success).toBe(false);
    expect(resA.code).toBe('CASUAL_FORCE_REJECTED');

    // 8B: '--force-reprovision' without operator authorization rejected
    const resB = runProvisioningForTest({ dataDir, keysDir, checkKeys: false, args: ['--force-reprovision'] });
    expect(resB.success).toBe(false);
    expect(resB.code).toBe('UNAUTHORIZED_FORCE_REPROVISION');

    // 8C: '--force-reprovision --confirm' non-interactive CLI bypass attempt rejected
    const resC = runProvisioningForTest({ dataDir, keysDir, checkKeys: false, args: ['--force-reprovision', '--confirm'] });
    expect(resC.success).toBe(false);
    expect(resC.code).toBe('UNAUTHORIZED_FORCE_REPROVISION');
  });

  // 9. Interactive authorized force-reprovision
  test('9. Interactive authorized force-reprovision resets marker with new UUID and initializes clean journal', () => {
    // Initial setup with old data
    fs.writeFileSync(markerPath, JSON.stringify({ installationId: 'old-uuid-999', provisionedAt: '2025-01-01' }));
    fs.writeFileSync(journalPath, JSON.stringify({ version: 1, jobs: { old_job: { state: 'PRINTING' } } }));

    // Simulate operator confirming YES in provision_agent.bat
    process.env.AGENT_REPROVISION_AUTH = 'AUTHORIZED_BY_OPERATOR';

    const res = runProvisioningForTest({
      dataDir,
      keysDir,
      checkKeys: false,
      args: ['--force-reprovision']
    });

    // Verification: Succeeded and environment variable scrubbed
    expect(res.success).toBe(true);
    expect(res.code).toBe('FORCE_REPROVISIONED');
    expect(process.env.AGENT_REPROVISION_AUTH).toBeUndefined();

    const newMarker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    expect(newMarker.installationId).not.toBe('old-uuid-999');
    expect(newMarker.schemaVersion).toBe(1);

    const newJournal = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
    expect(newJournal.jobs).toEqual({});
  });
});
