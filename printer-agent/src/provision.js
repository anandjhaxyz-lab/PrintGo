const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const JobJournal = require('./journal');
const journalSecret = require('./journalSecret');
const installationKey = require('./installationKey');
const { provisionAgentRsaKeyPair } = require('./agentRsaKeyPair');
const { acquireAgentLifecycleLock } = require('./agentLifecycleLock');

function createFreshProvisioningState(statePath, machineKey, installationId) {
  const payload = {
    version: 1,
    installationId,
    startedAt: new Date().toISOString()
  };
  const signature = crypto.createHmac('sha256', machineKey)
    .update(JSON.stringify(payload), 'utf8')
    .digest('hex');
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, JSON.stringify({ ...payload, signature }, null, 2), {
    encoding: 'utf8',
    flag: 'wx',
    mode: 0o600
  });
  return payload;
}

function readFreshProvisioningState(statePath, machineKey) {
  if (!fs.existsSync(statePath)) {
    const error = new Error('No interrupted fresh provisioning state exists. Automatic recovery is not permitted.');
    error.code = 'FRESH_PROVISIONING_STATE_MISSING';
    throw error;
  }
  let record;
  try {
    record = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  } catch (cause) {
    const error = new Error('Fresh provisioning state file is unreadable or malformed.');
    error.code = 'FRESH_PROVISIONING_STATE_INVALID';
    error.cause = cause;
    throw error;
  }
  if (
    !record ||
    record.version !== 1 ||
    typeof record.installationId !== 'string' ||
    !record.installationId.trim() ||
    typeof record.startedAt !== 'string' ||
    !Number.isFinite(Date.parse(record.startedAt)) ||
    typeof record.signature !== 'string' ||
    !/^[a-f0-9]{64}$/i.test(record.signature)
  ) {
    const error = new Error('Fresh provisioning state fields are invalid.');
    error.code = 'FRESH_PROVISIONING_STATE_INVALID';
    throw error;
  }
  const payload = {
    version: record.version,
    installationId: record.installationId,
    startedAt: record.startedAt
  };
  const expected = crypto.createHmac('sha256', machineKey)
    .update(JSON.stringify(payload), 'utf8')
    .digest();
  const actual = Buffer.from(record.signature, 'hex');
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
    const error = new Error('Fresh provisioning state integrity check failed.');
    error.code = 'FRESH_PROVISIONING_STATE_INVALID';
    throw error;
  }
  return payload;
}
function runProvisioningUnlocked(options = {}) {
  const args = options.args || process.argv.slice(2);
  const dataDir = options.dataDir || path.join(__dirname, '../data');
  const journalPath = options.journalPath || path.join(dataDir, 'jobs.journal.json');
  const markerPath = options.markerPath || path.join(dataDir, '.installation_marker');
  const secretPath = options.secretPath || path.join(dataDir, '.journal_secret');
  const keysDir = options.keysDir || path.join(__dirname, '../keys');
  const provisioningStatePath = options.provisioningStatePath || path.join(dataDir, '.fresh_provisioning_in_progress');

  const hasForceReprovision = args.includes('--force-reprovision') || !!options.forceReprovision;
  const hasResumeFreshProvisioning = args.includes('--resume-fresh-provisioning') || !!options.resumeFreshProvisioning;
  const hasCasualForce = args.includes('--force');

  if (hasForceReprovision && hasResumeFreshProvisioning) {
    const msg = 'Force-reprovision and interrupted fresh-provisioning recovery cannot be combined.';
    if (options.throwOnError) throw new Error(msg);
    return { success: false, code: 'CONFLICTING_PROVISIONING_MODES', error: msg };
  }

  // 1. Strictly reject casual '--force' alias
  if (hasCasualForce && !hasForceReprovision) {
    const msg = "Error: Casual '--force' flag is rejected. You must pass '--force-reprovision' explicitly for destructive reprovisioning.";
    if (options.throwOnError) throw new Error(msg);
    console.error(`\n❌ ${msg}\n`);
    return { success: false, code: 'CASUAL_FORCE_REJECTED', error: msg };
  }

  // 1a. Validate machineKey upfront to prevent partial file writes on missing key
  const rawMachineKey = options.machineKey !== undefined ? options.machineKey : process.env.MACHINE_KEY;
  if (typeof rawMachineKey !== 'string' || rawMachineKey.trim() === '') {
    const msg = "Provisioning rejected: machineKey is required, non-empty, and must be configured in .env or passed as option.";
    if (options.throwOnError) throw new journalSecret.JournalSecretError('MISSING_MACHINE_KEY', msg);
    console.error(`\n❌ ${msg}\n`);
    return { success: false, code: 'MISSING_MACHINE_KEY', error: msg };
  }
  const effectiveMachineKey = rawMachineKey.trim();

  // 2. Check existing state
  const instPrivKeyPath = options.installationPrivateKeyPath || path.join(dataDir, '.installation_key.enc');
  const instPubKeyPath = options.installationPublicKeyPath || path.join(dataDir, 'installation_key.pub');
  const journalExists = fs.existsSync(journalPath);
  const markerExists = fs.existsSync(markerPath);
  const secretExists = fs.existsSync(secretPath);
  const agentPublicKeyExists = fs.existsSync(path.join(keysDir, 'public.pem'));
  const agentPrivateKeyExists = fs.existsSync(path.join(keysDir, 'private.pem'));
  const keysExist = agentPublicKeyExists || agentPrivateKeyExists;
  const instKeyExists = fs.existsSync(instPrivKeyPath) || fs.existsSync(instPubKeyPath);
  const provisioningStateExists = fs.existsSync(provisioningStatePath);
  const isExisting = markerExists || keysExist || secretExists || instKeyExists || provisioningStateExists;
  if (hasForceReprovision && provisioningStateExists) {
    const msg = 'An interrupted fresh installation must use --resume-fresh-provisioning; force-reprovision is blocked.';
    if (options.throwOnError) throw new Error(msg);
    return { success: false, code: 'INTERRUPTED_FRESH_INSTALL_REQUIRES_RESUME', error: msg };
  }
  // 2a. Explicit, integrity-checked recovery of an interrupted genuine fresh installation.
  if (hasResumeFreshProvisioning) {
    try {
      const state = readFreshProvisioningState(provisioningStatePath, effectiveMachineKey);

      if (journalExists && !markerExists) {
        throw new Error('Journal exists without its installation marker. Recovery is refused.');
      }

      let marker = null;
      if (markerExists) {
        try {
          marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
        } catch {
          throw new Error('Existing installation marker is unreadable. Recovery is refused.');
        }
        if (marker.installationId !== state.installationId) {
          throw new Error('Provisioning state and installation marker IDs do not match. Recovery is refused.');
        }
      } else if (secretExists || instKeyExists) {
        throw new Error('Secret or installation identity key exists without its marker. Recovery is refused.');
      }

      if (journalExists) {
        let existingJournal;
        try {
          existingJournal = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
        } catch {
          throw new Error('Existing journal is unreadable. Recovery is refused.');
        }
        const jobs = existingJournal && existingJournal.jobs !== undefined
          ? existingJournal.jobs
          : existingJournal;
        if (!jobs || typeof jobs !== 'object' || Array.isArray(jobs) || Object.keys(jobs).length !== 0) {
          throw new Error('Journal contains job history or malformed data. Recovery is refused.');
        }
      }

      const rsaKeys = provisionAgentRsaKeyPair({ keysDir });
      if (!rsaKeys.publicKeyPem || !rsaKeys.privateKeyPem) {
        throw new Error('Agent RSA keypair could not be validated during recovery.');
      }

      const journal = new JobJournal(journalPath, {
        markerPath,
        secretPath,
        keysDir,
        checkKeys: false,
        checkSecret: false,
        machineKey: effectiveMachineKey,
        currentSid: options.currentSid,
        expectedSid: options.expectedSid,
        dpapiProvider: options.dpapiProvider,
        isProvisioning: true,
        resumeFreshProvisioning: true,
        installationId: state.installationId
      });

      if (journal.isCorrupted) {
        throw new Error('Recovery journal validation failed: ' + journal.corruptionReason);
      }
      if (journal.installationInfo?.installationId !== state.installationId) {
        throw new Error('Recovered journal installation identity does not match the signed provisioning state.');
      }
      if (Object.keys(journal.data || {}).length !== 0) {
        throw new Error('Recovered journal contains job history. Recovery is refused.');
      }

      if (fs.existsSync(secretPath)) {
        journalSecret.loadSecret({
          secretPath,
          markerPath,
          machineKey: effectiveMachineKey,
          currentSid: options.currentSid,
          expectedSid: options.expectedSid,
          dpapiProvider: options.dpapiProvider
        });
      } else {
        journalSecret.provisionSecret({
          secretPath,
          installationId: state.installationId,
          machineKey: effectiveMachineKey,
          currentSid: options.currentSid,
          dpapiProvider: options.dpapiProvider,
          userName: options.userName,
          forceReprovision: false
        });
      }

      if (options.provisionInstallationKey !== false) {
        const hasPrivateInstallationKey = fs.existsSync(instPrivKeyPath);
        const hasPublicInstallationKey = fs.existsSync(instPubKeyPath);
        if (hasPrivateInstallationKey !== hasPublicInstallationKey) {
          throw new Error('Installation identity keypair is incomplete. Operator recovery is required; existing key files were not changed.');
        }
        if (hasPrivateInstallationKey) {
          installationKey.loadInstallationKey({
            keyDir: dataDir,
            privateKeyPath: instPrivKeyPath,
            publicKeyPath: instPubKeyPath,
            markerPath,
            machineKey: effectiveMachineKey,
            currentSid: options.currentSid,
            expectedSid: options.expectedSid,
            dpapiProvider: options.dpapiProvider
          });
        } else {
          installationKey.provisionInstallationKey({
            keyDir: dataDir,
            privateKeyPath: instPrivKeyPath,
            publicKeyPath: instPubKeyPath,
            markerPath,
            installationId: state.installationId,
            machineKey: effectiveMachineKey,
            currentSid: options.currentSid,
            expectedSid: options.expectedSid,
            dpapiProvider: options.dpapiProvider,
            userName: options.userName,
            forceReprovision: false
          });
        }
      }

      journal.save();
      fs.unlinkSync(provisioningStatePath);
      console.log('Interrupted fresh provisioning resumed successfully.');
      return {
        success: true,
        code: 'FRESH_PROVISIONING_RESUMED',
        installationId: state.installationId,
        userSid: journal.installationInfo?.securityContext?.userSid
      };
    } catch (resumeError) {
      const msg = 'Interrupted fresh provisioning recovery failed: ' + resumeError.message;
      if (options.throwOnError) throw resumeError;
      console.error('\n' + msg + '\n');
      return { success: false, code: 'FRESH_PROVISIONING_RESUME_FAILED', error: msg };
    }
  }

  // 3. Force-reprovision handling
  if (hasForceReprovision) {
    // Strictly require authorized interactive execution via provision_agent.bat
    // or programmatic authorization in test harness
    const isAuthorized = (process.env.AGENT_REPROVISION_AUTH === 'AUTHORIZED_BY_OPERATOR') ||
                         options.confirm === true ||
                         options.authorized === true;

    // Immediately scrub authorization environment variable
    if (process.env.AGENT_REPROVISION_AUTH !== undefined) {
      delete process.env.AGENT_REPROVISION_AUTH;
    }

    if (!isAuthorized) {
      const msg = "Error: Destructive force-reprovisioning cannot be invoked directly or non-interactively. You must run provision_agent.bat --force-reprovision interactively and confirm with 'YES'.";
      if (options.throwOnError) throw new Error(msg);
      console.error(`\n❌ ${msg}\n`);
      return { success: false, code: 'UNAUTHORIZED_FORCE_REPROVISION', error: msg };
    }

    console.log('\n⚠️  EXECUTING AUTHORIZED FORCE-REPROVISION...');
    console.log('   Resetting installation marker, secret and initializing fresh journal...');

    const installationId = options.installationId || crypto.randomUUID();

    const journal = new JobJournal(journalPath, {
      markerPath,
      secretPath,
      keysDir,
      checkKeys: options.checkKeys !== undefined ? options.checkKeys : true,
      checkSecret: false,
      machineKey: effectiveMachineKey,
      currentSid: options.currentSid,
      expectedSid: options.expectedSid,
      dpapiProvider: options.dpapiProvider,
      isProvisioning: true,
      forceReprovision: true,
      installationId
    });

    if (journal.isCorrupted) {
      const msg = `Force-reprovision failed: ${journal.corruptionReason}`;
      if (options.throwOnError) throw new Error(msg);
      console.error(`\n❌ ${msg}\n`);
      return { success: false, code: 'PROVISION_FAILED', error: msg };
    }

    try {
      journalSecret.provisionSecret({
        secretPath,
        installationId,
        machineKey: effectiveMachineKey,
        currentSid: options.currentSid,
        dpapiProvider: options.dpapiProvider,
        userName: options.userName,
        forceReprovision: true
      });

      if (options.provisionInstallationKey !== false) {
        installationKey.provisionInstallationKey({
          keyDir: dataDir,
          privateKeyPath: instPrivKeyPath,
          publicKeyPath: instPubKeyPath,
          markerPath,
          installationId,
          machineKey: effectiveMachineKey,
          currentSid: options.currentSid,
          dpapiProvider: options.dpapiProvider,
          userName: options.userName,
          forceReprovision: true
        });
      }
    } catch (secErr) {
      const msg = `Force-reprovision secret generation failed: ${secErr.message}`;
      if (options.throwOnError) throw new Error(msg);
      console.error(`\n❌ ${msg}\n`);
      return { success: false, code: 'PROVISION_FAILED', error: msg };
    }

    // Persist clean initial journal to disk
    journal.save();

    console.log(`✅ Force-reprovision successful.`);
    console.log(`   New Installation ID: ${journal.installationInfo?.installationId}`);
    return {
      success: true,
      code: 'FORCE_REPROVISIONED',
      installationId: journal.installationInfo?.installationId,
      userSid: journal.installationInfo?.securityContext?.userSid
    };
  }

  // 4. Normal provisioning on an existing installation: MUST REFUSE
  if (journalExists && isExisting) {
    const msg = `Refusing normal provisioning: An active PrintGo installation with valid journal and marker is already present at ${journalPath}. Customer data was preserved.`;
    if (options.throwOnError) throw new Error(msg);
    console.error(`\n❌ ${msg}\n`);
    return { success: false, code: 'ALREADY_PROVISIONED', error: msg };
  }

  if (isExisting && !journalExists) {
    const msg = `Refusing normal provisioning: Existing installation anchors detected (marker/keys/secret exist) but journal file is missing. This machine failed closed to prevent duplicate prints. Operator must run '--force-reprovision' after clearing output tray.`;
    if (options.throwOnError) throw new Error(msg);
    console.error(`\n❌ ${msg}\n`);
    return { success: false, code: 'EXISTING_INSTALL_MISSING_JOURNAL', error: msg };
  }

  if (journalExists && !markerExists) {
    const msg = `Refusing normal provisioning: Existing journal file detected at ${journalPath}. To prevent overwriting customer history, normal provisioning is blocked.`;
    if (options.throwOnError) throw new Error(msg);
    console.error(`\n❌ ${msg}\n`);
    return { success: false, code: 'JOURNAL_EXISTS_UNANCHORED', error: msg };
  }

  // 5. Genuine fresh installation
  const installationId = options.installationId || crypto.randomUUID();
  // E2EE RSA keys are generated only after the checks above prove this is a genuine fresh install.
  // Existing installations with either key file are refused before reaching this point.
  try {
    createFreshProvisioningState(provisioningStatePath, effectiveMachineKey, installationId);
    const rsaResult = provisionAgentRsaKeyPair({ keysDir });
    if (!rsaResult.created) {
      throw new Error('Fresh provisioning found pre-existing RSA files; refusing silent adoption.');
    }
  } catch (rsaError) {
    const msg = 'Fresh Agent RSA key provisioning failed: ' + rsaError.message;
    if (options.throwOnError) throw rsaError;
    console.error('\n' + msg + '\n');
    return { success: false, code: 'AGENT_RSA_KEYPAIR_PROVISION_FAILED', error: msg };
  }

  console.log('\n📦 Initializing genuine fresh PrintGo Agent installation...');

  const journal = new JobJournal(journalPath, {
    markerPath,
    secretPath,
    keysDir,
    checkKeys: false,
    checkSecret: false,
    machineKey: effectiveMachineKey,
    currentSid: options.currentSid,
    expectedSid: options.expectedSid,
    dpapiProvider: options.dpapiProvider,
    isProvisioning: true,
    installationId
  });

  if (journal.isCorrupted) {
    const msg = `Fresh provisioning failed: ${journal.corruptionReason}`;
    if (options.throwOnError) throw new Error(msg);
    console.error(`\n❌ ${msg}\n`);
    return { success: false, code: 'PROVISION_FAILED', error: msg };
  }

  try {
    journalSecret.provisionSecret({
      secretPath,
      installationId,
      machineKey: effectiveMachineKey,
      currentSid: options.currentSid,
      dpapiProvider: options.dpapiProvider,
      userName: options.userName,
      forceReprovision: false
    });

    if (options.provisionInstallationKey !== false) {
      installationKey.provisionInstallationKey({
        keyDir: dataDir,
        privateKeyPath: instPrivKeyPath,
        publicKeyPath: instPubKeyPath,
        markerPath,
        installationId,
        machineKey: effectiveMachineKey,
        currentSid: options.currentSid,
        dpapiProvider: options.dpapiProvider,
        userName: options.userName,
        forceReprovision: false
      });
    }
  } catch (secErr) {
    const msg = `Fresh provisioning secret generation failed: ${secErr.message}`;
    if (options.throwOnError) throw new Error(msg);
    console.error(`\n❌ ${msg}\n`);
    return { success: false, code: 'PROVISION_FAILED', error: msg };
  }

  // Persist the clean initial journal to disk so normal startup finds it
  journal.save();
  fs.unlinkSync(provisioningStatePath);

  console.log(`✅ Genuine fresh provisioning completed successfully.`);
  console.log(`   Installation ID: ${journal.installationInfo?.installationId}`);
  console.log(`   Journal Created: ${journalPath}`);
  console.log(`   Marker Created:  ${markerPath}`);
  console.log(`   Secret Created:  ${secretPath}\n`);

  return {
    success: true,
    code: 'FRESH_PROVISIONED',
    installationId: journal.installationInfo?.installationId,
    userSid: journal.installationInfo?.securityContext?.userSid
  };
}

function runProvisioning(options = {}) {
  const dataDir = options.dataDir || path.join(__dirname, '../data');
  const lockPath = options.lifecycleLockPath || path.join(dataDir, '.agent_lifecycle.lock');
  let releaseLock;
  try {
    releaseLock = acquireAgentLifecycleLock({ lockPath });
  } catch (lockError) {
    if (options.throwOnError) throw lockError;
    console.error('\n' + lockError.message + '\n');
    return { success: false, code: lockError.code || 'AGENT_LIFECYCLE_LOCK_FAILED', error: lockError.message };
  }
  try {
    return runProvisioningUnlocked(options);
  } finally {
    try { releaseLock(); }
    catch (releaseError) { console.error('CRITICAL: lifecycle lock release failed: ' + releaseError.message); }
  }
}
if (require.main === module) {
  const result = runProvisioning();
  process.exit(result.success ? 0 : 1);
}

module.exports = { runProvisioning };
