require('dotenv').config();
const { io } = require('socket.io-client');
const { buildSocketClientOptions } = require('./src/socketClientConfig');
const { monitorEventLoopDelay } = require('perf_hooks');
const axios = require('axios');
const fs = require('fs');
const path = require('path');
const os = require('os');
const util = require('util');
const { exec, execFile } = require('child_process');
const execFileAsync = util.promisify(execFile);
const crypto = require('crypto');
const forge = require('node-forge');
let pdfParse;
try {
  const pdfModule = require('pdf-parse');
  // pdf-parse v2 exports { PDFParse } class, v1 exports a function directly
  pdfParse = typeof pdfModule === 'function' ? pdfModule : null;
} catch(e) {
  pdfParse = null;
}
const SpoolerMonitor = require('./src/spooler');
const JobJournal = require('./src/journal');
const { PrinterFleetManager } = require('./src/printerFleetManager');
const { PrinterDeviceQueue } = require('./src/printerDeviceQueue');
const { PrinterDispatchAuthorizer } = require('./src/dispatchAuthorization');
const {
  discoverWindowsPrinters,
  normalizeDiscoveryTimeoutMs
} = require('./src/windowsPrinterDiscovery');
const {
  buildAgentHello,
  validatePrinterDeviceRegistry
} = require('./src/agentProtocol');
const {
  parseDiscoveryModeConfig,
  evaluatePrintJobSafety
} = require('./src/discoveryMode');
const journal = new JobJournal();
if (journal.isCorrupted || !journal.secret) {
  console.error(`🚨 CRITICAL: Journal integrity / security context check failed: ${journal.corruptionReason || 'Missing secret'}`);
  console.error(`🚨 Agent running in LOCKED mode: all physical dispatches will be refused.`);
}
const agentPackage = require('./package.json');
const discoveryModeConfig = parseDiscoveryModeConfig();
if (!discoveryModeConfig.isValid) {
  console.error(`🔥 CRITICAL CONFIG ERROR: ${discoveryModeConfig.error}`);
  console.error('Fails closed: DISCOVERY_ONLY mode enforced; all print jobs will be refused.');
}

process.on('uncaughtException', (err) => {
  console.error('🔥 CRITICAL ERROR: Uncaught Exception:', err);
});

process.on('unhandledRejection', (reason, promise) => {
  console.error('🔥 CRITICAL ERROR: Unhandled Rejection at:', promise, 'reason:', reason);
});

const BACKEND_URL = process.env.BACKEND_URL || 'http://localhost:5000';
const PRINTER_NAME = process.env.PRINTER_NAME || null; 
const MACHINE_KEY = process.env.MACHINE_KEY;

if (!MACHINE_KEY) {
  console.error('🔥 FATAL ERROR: MACHINE_KEY is not defined in .env');
  process.exit(1);
}

if (PRINTER_NAME && !/^[a-zA-Z0-9_\-\s\(\)\.]+$/.test(PRINTER_NAME)) {
  console.error('🔥 FATAL ERROR: PRINTER_NAME contains invalid characters. Only alphanumeric, space, underscore, dash, and parentheses are allowed.');
  process.exit(1);
}

// P3-003: Printer Compatibility & Driver Validation
async function validatePrinter() {
    if (discoveryModeConfig.isDiscoveryOnly) {
        console.log(`\n🔍  Running in DISCOVERY-ONLY MODE. Skipping physical printer validation.`);
        return;
    }
    if (PRINTER_NAME === 'SimulationMode') {
        console.log(`\n🖨️  Running in SIMULATION MODE. Skipping printer validation.`);
        return;
    }
    try {
        if (os.platform() === 'win32') {
            await execFileAsync('powershell.exe', ['-Command', `Get-Printer -Name '${PRINTER_NAME}' -ErrorAction Stop | Select-Object Name`]);
            console.log(`\n✅ Validated local Windows printer: ${PRINTER_NAME}`);
        } else {
            await execFileAsync('lpstat', ['-p', PRINTER_NAME]);
            console.log(`\n✅ Validated local CUPS printer: ${PRINTER_NAME}`);
        }
    } catch (error) {
        console.error(`\n🔥 FATAL ERROR: Printer '${PRINTER_NAME}' does not exist on this machine.`);
        console.error(`Please verify the PRINTER_NAME in .env matches exactly.\n`);
        process.exit(1);
    }
}

if (PRINTER_NAME) {
    validatePrinter();
} else {
  console.warn('⚠️  WARNING: PRINTER_NAME is not set. Running in simulation mode (no physical printing).');
}

console.log(`🖨️  PrintGo Enterprise Printer Agent Starting...`);
if (discoveryModeConfig.isDiscoveryOnly) {
  console.log(`🔒 DISCOVERY_ONLY mode is ACTIVE. All physical and simulated printing is completely disabled.`);
}
console.log(`🔗 Connecting to cloud backend: ${BACKEND_URL}`);

const tempDir = path.join(__dirname, 'temp');
if (!fs.existsSync(tempDir)) {
  fs.mkdirSync(tempDir);
}

const socket = io(BACKEND_URL, buildSocketClientOptions(MACHINE_KEY));
const socketManager = socket.io;

// Manager-level diagnostics distinguish initial failures from reconnect cycles.
socketManager?.on('reconnect_attempt', (attempt) => {
  console.warn('[SOCKET] Reconnect attempt ' + attempt + '; transport=' + (socket.io?.engine?.transport?.name || 'pending') + '.');
});
socketManager?.on('reconnect', (attempt) => {
  console.info('[SOCKET] Reconnected after ' + attempt + ' attempt(s).');
});
socketManager?.on('reconnect_error', (error) => {
  console.warn('[SOCKET] Reconnect error (type=' + (error?.type || 'unknown') + ').');
});
socketManager?.on('reconnect_failed', () => {
  console.error('[SOCKET] Reconnect attempts exhausted; manager stopped retrying.');
});

// Record unusually long local event-loop stalls without logging job or credential data.
const eventLoopDelayMonitor = monitorEventLoopDelay({ resolution: 50 });
eventLoopDelayMonitor.enable();
const eventLoopDelayLogTimer = setInterval(() => {
  const maxDelayMs = eventLoopDelayMonitor.max / 1e6;
  if (maxDelayMs >= 1000) {
    console.warn('[HEALTH] Event-loop delay spike observed (max=' + maxDelayMs.toFixed(1) + 'ms over last minute).');
  }
  eventLoopDelayMonitor.reset();
}, 60000);
eventLoopDelayLogTimer.unref();
const dispatchAuthorizer = new PrinterDispatchAuthorizer(socket);

// Persistent RSA Keypair for E2EE across restarts
const keysDir = path.join(__dirname, 'keys');
if (!fs.existsSync(keysDir)) fs.mkdirSync(keysDir, { recursive: true });

const pubKeyPath = path.join(keysDir, 'public.pem');
const privKeyPath = path.join(keysDir, 'private.pem');

let publicKeyPem;
let privateKeyPem;

if (fs.existsSync(pubKeyPath) && fs.existsSync(privKeyPath)) {
  console.log('🔐 Loading existing RSA Keypair for E2EE...');
  publicKeyPem = fs.readFileSync(pubKeyPath, 'utf8');
  privateKeyPem = fs.readFileSync(privKeyPath, 'utf8');
  console.log('✅ Keys loaded from disk.');
} else {
  console.log('🔐 Generating persistent RSA-OAEP Keypair for End-to-End Encryption...');
  const rsaKeypair = forge.pki.rsa.generateKeyPair({ bits: 2048, e: 0x10001 });
  publicKeyPem = forge.pki.publicKeyToPem(rsaKeypair.publicKey);
  privateKeyPem = forge.pki.privateKeyToPem(rsaKeypair.privateKey);
  fs.writeFileSync(pubKeyPath, publicKeyPem, 'utf8');
  fs.writeFileSync(privKeyPath, privateKeyPem, 'utf8');
  console.log('✅ New persistent keys generated and saved to disk.');
}

const spoolerMonitor = new SpoolerMonitor({ execFile, printerName: PRINTER_NAME, journal });
const printerDeviceQueue = new PrinterDeviceQueue();
const activePrintJobIds = new Set();

let statusInterval = null;
let registeredMachineId = null;
let fleetProtocolAccepted = false;
let fleetManager = null;
let latestRegistryIssuedAt = 0;
let highestRegistryIssuedAtSeen = 0;
let registryConnectionGeneration = 0;
let registryResponseSequence = 0;
let pendingRegistryRefresh = null;

const disposeCurrentFleetManager = () => {
  if (fleetManager && typeof fleetManager.dispose === 'function') {
    fleetManager.dispose();
  } else if (fleetManager && typeof fleetManager.cancelPendingStatusChecks === 'function') {
    fleetManager.cancelPendingStatusChecks();
  }
};

const settleRegistryRefresh = (requestId, accepted, details = {}) => {
  const pending = pendingRegistryRefresh;
  if (!pending || pending.requestId !== requestId) return false;

  clearTimeout(pending.timeoutId);
  pendingRegistryRefresh = null;
  if (accepted) {
    pending.resolve(details);
  } else {
    pending.reject(new Error(details.message || details.code || 'PrinterDevice registry refresh failed.'));
  }
  return true;
};

const requestLatestPrinterRegistry = () => {
  if (!fleetProtocolAccepted || !registeredMachineId) {
    return Promise.reject(new Error('Multi-printer Agent protocol is not authenticated.'));
  }
  if (pendingRegistryRefresh) return pendingRegistryRefresh.promise;

  const requestId = crypto.randomUUID();
  let resolvePromise;
  let rejectPromise;
  const promise = new Promise((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });

  const pending = {
    requestId,
    promise,
    resolve: resolvePromise,
    reject: rejectPromise,
    timeoutId: null,
    startedAt: Date.now()
  };
  pendingRegistryRefresh = pending;
  console.info('[REGISTRY] Refresh requested (timeoutMs=15000).');
  pending.timeoutId = setTimeout(() => {
    if (pendingRegistryRefresh?.requestId !== requestId) return;
    const elapsedMs = Date.now() - pending.startedAt;
    console.warn(`[REGISTRY] Refresh timed out (elapsedMs=${elapsedMs}, timeoutMs=15000).`);
    // Invalidate a matching response that arrived but is still waiting on discovery.
    registryResponseSequence += 1;
    settleRegistryRefresh(requestId, false, {
      code: 'REGISTRY_REFRESH_TIMEOUT',
      message: 'The backend did not complete a fresh PrinterDevice registry sync within 15 seconds.'
    });
  }, 15000);

  socket.emit('printer_device_registry_request', { requestId });
  return promise;
};
socket.on('connect', () => {
  console.info('[SOCKET] Connected (socketId=' + socket.id + ', transport=' + (socket.io?.engine?.transport?.name || 'unknown') + ').');
  socket.io?.engine?.once('upgrade', (transport) => {
    console.info('[SOCKET] Transport upgraded to ' + (transport?.name || 'unknown') + '.');
  });
  registryConnectionGeneration += 1;
  registryResponseSequence += 1;
  highestRegistryIssuedAtSeen = 0;
  disposeCurrentFleetManager();
  console.log(`✅ Connected to cloud backend! (Socket ID: ${socket.id})`);
  fleetProtocolAccepted = false;
  fleetManager = null;
  latestRegistryIssuedAt = 0;
  
  // Register Public Key with Backend for E2EE
  socket.emit('register_public_key', { publicKey: publicKeyPem });

  // Negotiate the additive fleet protocol. Older backends ignore this event;
  // the existing single-printer flow remains active in that case.
  socket.emit('printer_agent_hello', buildAgentHello({
    agentVersion: agentPackage.version,
    markerPath: journal.markerPath,
    journalSchemaVersion: 2
  }));
  
  // Clear any previous interval to prevent leaks on reconnect
  if (statusInterval) clearInterval(statusInterval);
  
  // Per-device monitoring is enabled only after a machine-bound registry is
  // validated. Until then, keep the legacy PRINTER_NAME status path unchanged.
  statusInterval = setInterval(() => {
    if (fleetManager && fleetManager.monitors.size > 0) {
      fleetManager.checkPrinterStatuses(socket);
    } else {
      spoolerMonitor.checkPrinterStatus(socket);
    }
  }, PrinterFleetManager.STATUS_POLL_INTERVAL_MS); // 45s sweep cadence with 40s throttle for 5s jitter headroom.
});

socket.on('printer_registration_failed', (data) => {
  console.error('❌ Registration Failed:', data.error);
  process.exit(1);
});

socket.on('printer_registered_success', (data) => {
  registeredMachineId = typeof data?.machineId === 'string' ? data.machineId : null;
  console.log(`✅ Registration Success. Machine: ${data.name}`);
});

socket.on('printer_agent_hello_ack', (ack) => {
  if (ack && typeof ack.machineId === 'string') {
    registeredMachineId = ack.machineId;
  }
  if (!ack || ack.accepted !== true) {
    fleetProtocolAccepted = false;
    console.warn(`⚠️ Multi-printer protocol not negotiated: ${ack?.reason || ack?.code || 'backend did not accept hello'}`);
    return;
  }

  fleetProtocolAccepted = ack.supportsMultiPrinter === true;
  if (fleetProtocolAccepted) {
    console.log(`✅ Multi-printer protocol v${ack.protocolVersion} accepted for Machine ${ack.machineId} (limit: ${ack.maxPrinters})`);
  } else {
    console.log('ℹ️ Backend accepted Agent hello; legacy single-printer mode remains active on this platform.');
  }
});

socket.on('printer_device_registry', async (payload) => {
  const responseConnectionGeneration = registryConnectionGeneration;
  let responseSequence = null;
  let registryIssuedAt = NaN;
  let nextFleetManager = null;
  const requestId = typeof payload?.requestId === 'string' ? payload.requestId : null;
  const matchingPending = requestId && pendingRegistryRefresh?.requestId === requestId
    ? pendingRegistryRefresh
    : null;
  const registryRequestStartedAt = matchingPending?.startedAt ?? null;
  const responseElapsedMs = registryRequestStartedAt === null ? null : Date.now() - registryRequestStartedAt;
  const responseDeviceCount = Array.isArray(payload?.devices) ? payload.devices.length : 'invalid';
  console.info(`[REGISTRY] Response received (matchedRequest=${Boolean(matchingPending)}, elapsedMs=${responseElapsedMs ?? 'n/a'}, deviceCount=${responseDeviceCount}).`);
  if (requestId && !matchingPending) {
    console.warn('[REGISTRY] Ignoring a late response for a request that is no longer pending.');
    return;
  }
  if (!fleetProtocolAccepted) {
    console.warn('⚠️ Ignoring PrinterDevice registry because multi-printer capability was not negotiated.');
    if (requestId) settleRegistryRefresh(requestId, false, { code: 'AGENT_PROTOCOL_NOT_NEGOTIATED' });
    return;
  }

  try {
    registryIssuedAt = Date.parse(payload?.issuedAt);
    if (!Number.isFinite(registryIssuedAt)) {
      throw new Error('Backend PrinterDevice registry is missing a valid issuedAt timestamp.');
    }
    if (registryIssuedAt < highestRegistryIssuedAtSeen) {
      if (requestId) {
        settleRegistryRefresh(requestId, true, {
          machineId: registeredMachineId,
          deviceCount: responseDeviceCount,
          superseded: true
        });
      }
      return;
    }
    highestRegistryIssuedAtSeen = registryIssuedAt;
    responseSequence = ++registryResponseSequence;
    const devices = validatePrinterDeviceRegistry(payload, registeredMachineId);
    const discoveryOptions = {
      execFile,
      timeoutMs: normalizeDiscoveryTimeoutMs(process.env.DISCOVERY_TIMEOUT_MS)
    };
    const discoveredPrinters = await discoverWindowsPrinters(discoveryOptions);
    if (
      responseConnectionGeneration !== registryConnectionGeneration ||
      responseSequence !== registryResponseSequence
    ) {
      if (requestId) {
        settleRegistryRefresh(requestId, true, {
          machineId: registeredMachineId,
          deviceCount: devices.length,
          superseded: true
        });
      }
      return;
    }

    nextFleetManager = new PrinterFleetManager({
      maxDevices: 10,
      journal,
      discoverPrinters: async () => discoveredPrinters,
      getDeviceRegistry: async () => devices,
      monitorFactory: ({ printerDevice, printerName }) => new SpoolerMonitor({
        execFile,
        printerName,
        printerDeviceId: printerDevice.id,
        journal
      })
    });

    const fleet = await nextFleetManager.refresh();
    // A newer response or socket generation may have superseded this async build.
    // Dispose its unpublished monitors instead of leaking them or replacing the current fleet.
    const responseIsCurrent =
      responseConnectionGeneration === registryConnectionGeneration &&
      responseSequence === registryResponseSequence &&
      registryIssuedAt >= highestRegistryIssuedAtSeen &&
      registryIssuedAt >= latestRegistryIssuedAt;
    if (!responseIsCurrent) {
      nextFleetManager.dispose();
      if (requestId) {
        settleRegistryRefresh(requestId, true, {
          machineId: registeredMachineId,
          deviceCount: devices.length,
          superseded: true
        });
      }
      return;
    }
    disposeCurrentFleetManager();
    latestRegistryIssuedAt = registryIssuedAt;
    fleetManager = nextFleetManager;

    // Initial hello performs a full inventory report. A print-time refresh only
    // synchronizes the approved registry and must not generate redundant reports.
    if (!requestId) {
      socket.emit('printer_inventory_report', {
        protocolVersion: 1,
        discoveredPrinters
      });
    }

    const readyCount = fleet.filter((device) => device.canPrint).length;
    const monitorCount = nextFleetManager.monitors.size;
    const syncElapsedMs = registryRequestStartedAt === null ? null : Date.now() - registryRequestStartedAt;
    for (const device of fleet) {
      console.log(`[FLEET_DEVICE] ${JSON.stringify({
        printerDeviceId: device.id,
        displayName: device.displayName,
        windowsPrinterName: device.windowsPrinterName,
        status: device.status,
        hasApprovalEvidence: Boolean(device.approvedAt),
        availability: device.availability,
        canPrint: device.canPrint,
        reason: device.reason
      })}`);
    }
    console.log(`🖨️ Printer fleet synchronized: ${discoveredPrinters.length} Windows queue(s) discovered; ${monitorCount} device monitor(s) active (${readyCount} ready to print).`);
    console.info(`[REGISTRY] Sync completed (elapsedMs=${syncElapsedMs ?? 'n/a'}, registryDeviceCount=${devices.length}, discoveredQueueCount=${discoveredPrinters.length}, activeMonitorCount=${monitorCount}, readyDeviceCount=${readyCount}).`);

    if (!requestId && monitorCount > 0) {
      fleetManager.checkPrinterStatuses(socket);
    }

    if (requestId) {
      settleRegistryRefresh(requestId, true, {
        machineId: registeredMachineId,
        deviceCount: devices.length,
        approvedCount: readyCount,
        monitorCount
      });
    }
  } catch (error) {
    if (nextFleetManager && typeof nextFleetManager.dispose === 'function') {
      nextFleetManager.dispose();
    }
    // A failed older response must not dispose a newer, successfully published fleet.
    const responseIsCurrent =
      responseConnectionGeneration === registryConnectionGeneration &&
      (responseSequence === null || responseSequence === registryResponseSequence);
    if (responseIsCurrent && (!Number.isFinite(registryIssuedAt) || registryIssuedAt >= latestRegistryIssuedAt)) {
      // Fail closed: a bad current registry or Windows inventory cannot enable a printer.
      disposeCurrentFleetManager();
      fleetManager = null;
    }
    const syncElapsedMs = registryRequestStartedAt === null ? null : Date.now() - registryRequestStartedAt;
    console.error(`❌ Multi-printer registry synchronization failed: ${error.message}`);
    console.warn(`[REGISTRY] Sync failed (elapsedMs=${syncElapsedMs ?? 'n/a'}, errorType=${error?.name || 'unknown'}).`);
    if (requestId) {
      settleRegistryRefresh(requestId, false, {
        code: 'REGISTRY_SYNC_FAILED',
        message: error.message
      });
    }
  }
});

socket.on('printer_device_registry_error', (payload) => {
  const matchingPending = payload?.requestId && pendingRegistryRefresh?.requestId === payload.requestId
    ? pendingRegistryRefresh
    : null;
  if (payload?.requestId && !matchingPending) {
    console.warn('[REGISTRY] Ignoring an error for a request that is no longer pending.');
    return;
  }
  if (matchingPending) registryResponseSequence += 1;
  const elapsedMs = matchingPending ? Date.now() - matchingPending.startedAt : null;
  console.warn(`[REGISTRY] Backend returned registry error (elapsedMs=${elapsedMs ?? 'n/a'}, code=${payload?.code || 'unknown'}).`);
  console.warn(`⚠️ PrinterDevice registry unavailable: ${payload?.message || payload?.code || 'unknown error'}`);
  if (payload?.requestId) {
    settleRegistryRefresh(payload.requestId, false, {
      code: payload.code || 'REGISTRY_UNAVAILABLE',
      message: payload.message || 'Backend registry refresh failed.'
    });
  }
});

socket.on('printer_inventory_report_ack', (ack) => {
  if (ack?.accepted) {
    console.log(`✅ Backend received discovery inventory: ${ack.receivedCount} queue(s).`);
  } else {
    console.warn(`⚠️ Backend rejected discovery inventory: ${ack?.message || ack?.code || 'unknown error'}`);
  }
});

socket.on('machine_suspended', (data) => {
  console.error(`❌ MACHINE SUSPENDED: ${data.message}`);
  console.error(`Stopping printer agent...`);
  process.exit(1);
});

socket.on('disconnect', (reason) => {
  console.warn(`[SOCKET] Disconnected (reason=${reason || 'unknown'}, reconnectEnabled=${socket.active ? 'yes' : 'no'}).`);
  registryConnectionGeneration += 1;
  registryResponseSequence += 1;
  fleetProtocolAccepted = false;
  disposeCurrentFleetManager();
  fleetManager = null;
  if (pendingRegistryRefresh) {
    settleRegistryRefresh(pendingRegistryRefresh.requestId, false, {
      code: 'AGENT_DISCONNECTED',
      message: 'Agent disconnected while refreshing the PrinterDevice registry.'
    });
  }
  console.log(`❌ Disconnected from backend. Attempting to reconnect...`);
});

socket.on('connect_error', (err) => {
  // Log only the Socket.IO error type; message/description may contain server or transport details.
  console.error(`[SOCKET] Connection error (type=${err?.type || 'unknown'}).`);
});

socket.on('ack_job_completed', ({ jobId }) => {
  console.log(`✅ Backend acknowledged completion for Job ${jobId}`);
  journal.recordAcknowledged(jobId);
});

socket.on('reconcile_active_jobs', ({ requestId, jobIds = [], jobBindings = {} } = {}) => {
  console.log(`🔍 Received reconciliation request [ReqID: ${requestId || 'legacy'}] from backend for jobs:`, jobIds);

  const bindingForJob = (jobId, entry) => {
    const hasServerBinding = Object.prototype.hasOwnProperty.call(jobBindings || {}, jobId);
    const serverBinding = hasServerBinding ? (jobBindings[jobId] || {}) : null;
    const journalBinding = entry && entry.printerDeviceId
      ? {
          printerDeviceId: entry.printerDeviceId,
          windowsPrinterName: entry.windowsPrinterName || null
        }
      : {};

    if (hasServerBinding) {
      const serverId = serverBinding.printerDeviceId || null;
      const serverQueue = serverBinding.windowsPrinterName || null;
      const localId = journalBinding.printerDeviceId || null;
      const localQueue = journalBinding.windowsPrinterName || null;
      return {
        binding: serverBinding,
        mismatch: Boolean(entry && (serverId !== localId || serverQueue !== localQueue))
      };
    }

    return { binding: journalBinding, mismatch: false };
  };

  // A corrupted journal is never evidence that a job was not dispatched.
  if (journal.isCorrupted) {
    console.error(`🔥 FAIL-CLOSED GUARD: Local journal is corrupted/unreadable (${journal.corruptionReason}). Refusing to report NOT_DISPATCHED!`);
    for (const jobId of jobIds) {
      const { binding } = bindingForJob(jobId, null);
      socket.emit('print_physical_ambiguous', {
        jobId,
        requestId,
        reason: `Local journal corrupted/unreadable: ${journal.corruptionReason}. Manual verification required.`,
        wasSeenInQueue: false,
        ...binding
      });
    }
    return;
  }

  for (const jobId of jobIds) {
    const entry = journal.getJob(jobId);
    const { binding, mismatch } = bindingForJob(jobId, entry);

    if (mismatch) {
      console.warn(`⚠️ Journal physical-printer binding differs from the backend job record for ${jobId}. Reporting AMBIGUOUS.`);
      socket.emit('print_physical_ambiguous', {
        jobId,
        requestId,
        reason: 'Journal PrinterDevice identity does not match the current database job binding.',
        wasSeenInQueue: false,
        ...binding
      });
    } else if (!entry) {
      // Backend-supplied binding lets the Agent prove an unseen device-bound
      // job was never received without guessing its PrinterDevice identity.
      console.log(`📡 Job ${jobId} was never recorded in local journal.`);
      socket.emit('job_reconciliation_report', {
        requestId,
        jobId,
        status: 'NOT_DISPATCHED',
        ...binding
      });
    } else if (journal.isCorruptedEntry(entry)) {
      console.warn(`⚠️ Incomplete/corrupted journal entry for Job ${jobId}. Reporting AMBIGUOUS.`);
      socket.emit('print_physical_ambiguous', {
        jobId,
        requestId,
        reason: 'Incomplete or malformed journal entry (missing required state)',
        wasSeenInQueue: false,
        ...binding
      });
    } else if (entry.state === 'RECEIVED') {
      // Proved never dispatched to spooler: safe to request re-dispatch.
      console.log(`📡 Job ${jobId} was received but never dispatched to spooler locally.`);
      socket.emit('job_reconciliation_report', {
        requestId,
        jobId,
        status: 'NOT_DISPATCHED',
        ...binding
      });
    } else if (entry.state === 'DISPATCH_INTENT') {
      // Driver dispatch intent without confirmed spooler handoff is ambiguous.
      console.warn(`⚠️ AMBIGUOUS DISPATCH: Job ${jobId} crashed during driver dispatch intent.`);
      socket.emit('print_physical_ambiguous', {
        jobId,
        requestId,
        reason: 'Agent crashed during driver dispatch intent window (unconfirmed spooler handoff)',
        wasSeenInQueue: false,
        ...binding
      });
    } else if (['COMPLETED_LOCALLY', 'ACKNOWLEDGED'].includes(entry.state)) {
      console.log(`📡 Reporting existing completion evidence for Job ${jobId} (state: ${entry.state})`);
      socket.emit('print_physical_success', {
        jobId,
        requestId,
        reconciled: true,
        dispatchedAt: entry.dispatchedAt || entry.dispatchIntentAt,
        completedAt: entry.completedAt,
        ...binding
      });
    } else if (['SPOOLER_ACCEPTED', 'DISPATCHED_TO_SPOOLER', 'SPOOLING'].includes(entry.state)) {
      console.log(`📡 Job ${jobId} was accepted by spooler prior to Agent restart. Reporting AMBIGUOUS.`);
      socket.emit('print_physical_ambiguous', {
        jobId,
        requestId,
        reason: 'Spooler accepted job before agent restart; physical clearance unverified',
        wasSeenInQueue: true,
        ...binding
      });
    } else {
      socket.emit('job_reconciliation_report', {
        requestId,
        jobId,
        status: entry.state,
        ...binding
      });
    }
  }
});

// checkPrinterStatus logic has been moved to src/spooler.js

socket.on('physical_print_job', (jobData) => {
  const jobId = jobData?.jobId;
  if (!jobId || typeof jobId !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(jobId)) {
    console.error(`❌ REJECTED Job: Invalid jobId format (potential injection): ${jobId}`);
    return;
  }

  // --- DISCOVERY_ONLY SAFETY GUARD ---
  const safetyCheck = evaluatePrintJobSafety(jobData, discoveryModeConfig);
  if (safetyCheck.blocked) {
    console.warn(`🛑 DISCOVERY_ONLY GUARD: Refused print job ${jobId}. ${safetyCheck.reason}`);
    socket.emit('print_spooler_error', {
      jobId,
      error: safetyCheck.reason,
      ...safetyCheck.deviceBinding
    });
    return;
  }

  const rawPrinterDeviceId = jobData?.printerDeviceId;
  const hasDeviceId = rawPrinterDeviceId !== undefined && rawPrinterDeviceId !== null;
  const laneQueueName = hasDeviceId ? jobData?.windowsPrinterName : PRINTER_NAME;
  const laneKey = typeof laneQueueName === 'string' && laneQueueName.trim()
    ? `queue:${laneQueueName.trim().toLocaleLowerCase('en-US')}`
    : (hasDeviceId
      ? `device:${typeof rawPrinterDeviceId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(rawPrinterDeviceId) ? rawPrinterDeviceId : 'invalid'}`
      : `legacy:${registeredMachineId || 'unregistered-machine'}`);

  printerDeviceQueue.enqueue(laneKey, async () => {
    if (activePrintJobIds.has(jobId)) {
      console.warn(`⚠️ Duplicate job event ${jobId} arrived while an Agent handler is already active.`);
      return;
    }
    activePrintJobIds.add(jobId);
    try {
      await processPhysicalPrintJob(jobData);
    } finally {
      activePrintJobIds.delete(jobId);
    }
  }).catch((error) => {
    console.error(`❌ Printer lane rejected job ${jobId}:`, error.message);
    socket.emit('print_spooler_error', {
      jobId,
      error: error.message,
      ...(jobData?.printerDeviceId ? {
        printerDeviceId: jobData.printerDeviceId,
        windowsPrinterName: jobData.windowsPrinterName
      } : {})
    });
  });
});

const processPhysicalPrintJob = async (jobData) => {
  // Command Injection Prevention (P0)
  if (!jobData.jobId || !/^[a-zA-Z0-9_-]+$/.test(jobData.jobId)) {
    console.error(`❌ REJECTED Job: Invalid jobId format (potential injection): ${jobData.jobId}`);
    return;
  }

  // Defense-in-depth discovery-only guard
  const safetyCheck = evaluatePrintJobSafety(jobData, discoveryModeConfig);
  if (safetyCheck.blocked) {
    console.warn(`🛑 DISCOVERY_ONLY GUARD: processPhysicalPrintJob refused dispatch for job ${jobData.jobId}. ${safetyCheck.reason}`);
    socket.emit('print_spooler_error', {
      jobId: jobData.jobId,
      error: safetyCheck.reason,
      ...safetyCheck.deviceBinding
    });
    return;
  }

  const deviceBound = jobData.printerDeviceId !== undefined && jobData.printerDeviceId !== null;
  const deviceBinding = deviceBound ? {
    printerDeviceId: jobData.printerDeviceId,
    windowsPrinterName: jobData.windowsPrinterName
  } : {};

  // Security Gate: Journal Integrity and Secret Verification (WP-1)
  if (journal.isCorrupted || !journal.secret) {
    const reason = journal.corruptionReason || 'Journal secret verification required before dispatch.';
    console.error(`🚨 DISPATCH BLOCKED: Job ${jobData.jobId}: ${reason}`);
    socket.emit('print_physical_ambiguous', {
      jobId: jobData.jobId,
      reason: `Security gate refused physical dispatch: ${reason}`,
      wasSeenInQueue: false,
      ...deviceBinding
    });
    return;
  }

  const existingJournalEntry = journal.getJob(jobData.jobId);

  // A completed journal entry can acknowledge a duplicate only when its immutable
  // physical-printer identity still matches the database-supplied event.
  if (existingJournalEntry) {
    const existingDeviceId = existingJournalEntry.printerDeviceId || null;
    const existingQueueName = existingJournalEntry.windowsPrinterName || null;
    if (
      existingDeviceId !== (deviceBound ? jobData.printerDeviceId : null) ||
      existingQueueName !== (deviceBound ? jobData.windowsPrinterName : null)
    ) {
      socket.emit('print_spooler_error', {
        jobId: jobData.jobId,
        error: 'Journal PrinterDevice binding mismatch. Physical dispatch refused.',
        ...deviceBinding
      });
      return;
    }
  }

  // Duplicate delivery must distinguish durable completion from uncertain
  // driver handoff. A dispatch intent is NOT proof of physical completion.
  const replayDisposition = journal.getReplayDisposition(jobData.jobId);
  if (replayDisposition === 'COMPLETED') {
    console.warn(`⚠️ IDEMPOTENCY GUARD: Job ${jobData.jobId} has durable local completion evidence. Refusing duplicate physical print.`);
    socket.emit('print_physical_success', { jobId: jobData.jobId, alreadyDispatched: true, ...deviceBinding });
    return;
  }

  if (replayDisposition === 'AMBIGUOUS') {
    const journalState = existingJournalEntry?.state || 'UNKNOWN';
    const spoolerMayHaveAccepted = ['DISPATCH_INTENT', 'DISPATCHED_TO_SPOOLER', 'SPOOLER_ACCEPTED', 'SPOOLING'].includes(journalState);
    const reason = journal.isCorrupted
      ? `Local journal corrupted/unreadable: ${journal.corruptionReason}. Manual verification required.`
      : `Duplicate job delivery found journal state "${journalState}" without durable physical-completion evidence. Manual verification required; automatic reprint refused.`;
    console.warn(`⚠️ AMBIGUOUS DUPLICATE: ${jobData.jobId}: ${reason}`);
    socket.emit('print_physical_ambiguous', {
      jobId: jobData.jobId,
      reason,
      wasSeenInQueue: spoolerMayHaveAccepted,
      ...deviceBinding
    });
    return;
  }

  let fileUrl = jobData.fileUrl;
  if (fileUrl && fileUrl.startsWith('https://localhost:5000')) {
    fileUrl = fileUrl.replace('https://localhost:5000', BACKEND_URL);
  } else if (fileUrl && !fileUrl.startsWith('http')) {
    fileUrl = `${BACKEND_URL}${fileUrl.startsWith('/') ? '' : '/'}${fileUrl}`;
  }
  
  // Extract original extension (default to .pdf if missing)
  const ext = jobData.originalName ? path.extname(jobData.originalName) : '.pdf';
  const localFilePath = path.join(tempDir, `${jobData.jobId}${ext}`);
  let printFilePath = localFilePath;
  let targetPrinterName = PRINTER_NAME;
  let targetSpoolerMonitor = spoolerMonitor;
  let dispatchLeaseAuthorization = null;
  let stopDispatchLeaseRenewal = null;
  let driverHandoffAttempted = false;

  try {
    if (deviceBound) {
      if (os.platform() !== 'win32') {
        throw new Error('Device-bound physical printing is supported only on Windows x64 Agent installations.');
      }
      // Refresh on every device-bound job so Admin approvals, disables and remaps
      // are authoritative before this job chooses a physical Windows queue.
      await requestLatestPrinterRegistry();
      if (!fleetProtocolAccepted || !fleetManager) {
        throw new Error('Authenticated multi-printer registry is unavailable. Device-bound dispatch is blocked.');
      }
      if (
        typeof jobData.printerDeviceId !== 'string' ||
        !/^[A-Za-z0-9_-]{1,128}$/.test(jobData.printerDeviceId) ||
        typeof jobData.windowsPrinterName !== 'string' ||
        !jobData.windowsPrinterName.trim() ||
        jobData.windowsPrinterName.length > 256
      ) {
        throw new Error('Device-bound job is missing a valid PrinterDevice ID and exact Windows queue name.');
      }

      const resolvedDevice = fleetManager.resolveForPrint(jobData.printerDeviceId);
      if (resolvedDevice.windowsPrinterName !== jobData.windowsPrinterName) {
        throw new Error('Server job queue name does not match the approved local PrinterDevice registry. Dispatch refused.');
      }
      targetPrinterName = resolvedDevice.windowsPrinterName;
      targetSpoolerMonitor = resolvedDevice.monitor;
    }

    if (deviceBound && (!targetPrinterName || !targetSpoolerMonitor)) {
      throw new Error('Device-bound job has no approved physical printer monitor. No legacy fallback is allowed.');
    }

    journal.recordReceived(jobData.jobId, {
      originalName: jobData.originalName,
      ...deviceBinding
    });

    console.log(`\n======================================================`);
    console.log(`📥 NEW PRINT JOB RECEIVED! [Job ID: ${jobData.jobId}]`);
    console.log(`📄 Document: ${jobData.originalName}`);
    if (deviceBound) console.log(`🖨️ Approved PrinterDevice: ${jobData.printerDeviceId} -> ${targetPrinterName}`);
    console.log(`======================================================`);

    console.log(`⬇️  Downloading PDF from cloud...`);
    const response = await axios({
      method: 'GET',
      url: fileUrl,
      responseType: 'arraybuffer', // Get as buffer for decryption
      headers: { 'x-machine-key': MACHINE_KEY }
    });

    let fileBuffer = response.data;

    // E2E Decryption & Page Verification
    if (jobData.encryptedKey && jobData.iv) {
      console.log(`🔒 Encrypted job detected. Decrypting...`);
      try {
        // 1. Decrypt AES Key using RSA Private Key
        const encryptedKeyBuffer = Buffer.from(jobData.encryptedKey, 'base64');
        const decryptedKey = crypto.privateDecrypt(
          {
            key: privateKeyPem,
            padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
            oaepHash: 'sha256'
          },
          encryptedKeyBuffer
        );

        // 2. Decrypt File Payload using AES-GCM
        const decipher = crypto.createDecipheriv('aes-256-gcm', decryptedKey, Buffer.from(jobData.iv, 'base64'));
        
        // Extract Auth Tag (last 16 bytes)
        const authTag = fileBuffer.slice(-16);
        const encryptedData = fileBuffer.slice(0, -16);
        
        decipher.setAuthTag(authTag);
        
        const decryptedBuffer = Buffer.concat([decipher.update(encryptedData), decipher.final()]);
        fileBuffer = decryptedBuffer;
        
        console.log(`✅ Decryption successful. Validating page count...`);
        
        // 3. Verify Page Count (Fraud Protection) - Only for PDFs
        const isPdf = fileBuffer.length > 5 && fileBuffer.toString('utf8', 0, 5) === '%PDF-';
        const claimedPages = jobData.pagesToPrint || 1;

        if (isPdf && pdfParse) {
          const pdfData = await pdfParse(fileBuffer);
          const actualPages = pdfData.numpages;
          
          if (actualPages > claimedPages) {
            throw new Error(`Fraud detected! Claimed pages: ${claimedPages}, Actual pages: ${actualPages}`);
          }
          console.log(`📄 Page count validated (${actualPages} pages).`);
        } else if (isPdf) {
          console.log(`⚠️  pdf-parse unavailable, skipping page count validation.`);
        } else {
          console.log(`🖼️ Image detected. Bypassing PDF page validation.`);
        }
      } catch (decErr) {
        throw new Error(`Security Exception: ${decErr.message}`);
      }
    }

    fs.writeFileSync(localFilePath, fileBuffer);
    console.log(`✅ File saved to disk. Validating format...`);

    const isWin = os.platform() === 'win32';

    // Convert Office formats to PDF if on Linux (Raspberry Pi)
    if (!isWin) {
      const officeExtensions = ['.doc', '.docx', '.ppt', '.pptx', '.xls', '.xlsx', '.txt'];
      if (officeExtensions.includes(ext.toLowerCase())) {
        console.log(`🔄 Converting ${ext} to PDF using LibreOffice...`);
        try {
          await execFileAsync('libreoffice', [
            '--headless',
            '--convert-to',
            'pdf',
            localFilePath,
            '--outdir',
            tempDir
          ]);
          printFilePath = path.join(tempDir, `${jobData.jobId}.pdf`);
          console.log(`✅ Conversion successful: ${printFilePath}`);
          // Delete the original Office document to save space
          if (fs.existsSync(localFilePath)) fs.unlinkSync(localFilePath);
        } catch (err) {
          console.error(`⚠️ LibreOffice conversion failed: ${err.message}`);
          throw new Error(`Failed to convert ${ext} document for printing. Please ensure LibreOffice is installed.`);
        }
      }
    }

    if (targetPrinterName) {
      if (isWin) {
        const ptp = require('pdf-to-printer');
        const printOptions = { printer: targetPrinterName };
        
        if (jobData.settings) {
          if (jobData.settings.copies) printOptions.copies = jobData.settings.copies;
          // Set monochrome: true for B&W, false for explicit color flag in SumatraPDF
          printOptions.monochrome = (jobData.settings.color === 'bw');
          // Set side: 'duplex' for double-sided, 'simplex' for single-sided
          printOptions.side = (jobData.settings.duplex === 'double') ? 'duplex' : 'simplex';
          if (jobData.settings.pageRangeType === 'custom' && jobData.settings.customRange) {
            if (/^[0-9,-]+$/.test(jobData.settings.customRange)) {
              printOptions.pages = jobData.settings.customRange;
            } else {
              console.error(`⚠️  WARNING: Invalid customRange input detected: ${jobData.settings.customRange}. Ignoring.`);
            }
          }
        }
        
        console.log(`⚙️  Windows Print options:`, JSON.stringify(printOptions));
        if (deviceBound) {
          // The initial fleet refresh can become stale while a large document is
          // downloading/decrypting. Re-authorize the exact DB job/device/queue
          // immediately before durable dispatch intent and driver submission.
          const leaseIdentity = {
            jobId: jobData.jobId,
            printerDeviceId: jobData.printerDeviceId,
            windowsPrinterName: targetPrinterName
          };
          dispatchLeaseAuthorization = await dispatchAuthorizer.authorize(leaseIdentity);
          stopDispatchLeaseRenewal = dispatchAuthorizer.startLeaseRenewal(
            dispatchLeaseAuthorization,
            leaseIdentity
          );
        }
        journal.recordDispatchIntent(jobData.jobId, {
          ...deviceBinding,
          printerName: targetPrinterName,
          settings: jobData.settings
        });
        driverHandoffAttempted = true;
        await ptp.print(printFilePath, printOptions);

        if (dispatchLeaseAuthorization) {
          const renewalStatus = dispatchAuthorizer.getLeaseRenewalStatus(dispatchLeaseAuthorization);
          if (!renewalStatus || renewalStatus.active !== true || renewalStatus.hadFailure || renewalStatus.invalidated || renewalStatus.renewed !== true) {
            const code = renewalStatus?.lastError || 'LEASE_RENEWAL_STATE_UNAVAILABLE';
            throw new Error(`Dispatch lease renewal became uncertain during driver handoff: ${code}`);
          }
        }
        if (stopDispatchLeaseRenewal) {
          stopDispatchLeaseRenewal();
          stopDispatchLeaseRenewal = null;
        }
        if (dispatchLeaseAuthorization) {
          dispatchAuthorizer.releaseLease(dispatchLeaseAuthorization, {
            jobId: jobData.jobId,
            printerDeviceId: jobData.printerDeviceId,
            windowsPrinterName: targetPrinterName
          });
          dispatchLeaseAuthorization = null;
        }
        journal.recordSpoolerAccepted(jobData.jobId, deviceBinding);
      } else {
        // Linux CUPS Support (Raspberry Pi)
        if (deviceBound) {
          throw new Error('Device-bound printing cannot use the legacy Linux CUPS path.');
        }
        const args = ['-d', targetPrinterName, '-t', jobData.jobId];
        
        if (jobData.settings) {
          if (jobData.settings.copies) args.push('-n', String(jobData.settings.copies));
          if (jobData.settings.duplex === 'double') args.push('-o', 'sides=two-sided-long-edge');
          else args.push('-o', 'sides=one-sided');
          
          if (jobData.settings.pageRangeType === 'custom' && jobData.settings.customRange) {
            if (/^[0-9,-]+$/.test(jobData.settings.customRange)) {
              args.push('-P', String(jobData.settings.customRange));
            } else {
              console.error(`⚠️  WARNING: Invalid customRange input detected: ${jobData.settings.customRange}. Ignoring.`);
            }
          }
        }
        args.push(printFilePath);
        
        console.log(`⚙️  Linux Print command: lp ${args.join(' ')}`);
        journal.recordDispatchIntent(jobData.jobId, {
          printerName: targetPrinterName,
          settings: jobData.settings
        });
        await execFileAsync('lp', args);
        journal.recordSpoolerAccepted(jobData.jobId);
      }
      
      console.log(`🖨️  SUCCESS: Job ${jobData.jobId} sent to Print Spooler!`);
      
      // Notify backend that spooler accepted the job
      socket.emit('print_spooler_success', { jobId: jobData.jobId, ...deviceBinding });

      // P3-001: True Print Verification via the monitor bound to this exact queue.
      targetSpoolerMonitor.startPollingJob(jobData.jobId, printFilePath, socket, deviceBinding);
    } else {
      // Simulation mode bypass (No physical printer)
      journal.recordDispatchIntent(jobData.jobId, { mode: 'simulation', ...deviceBinding });
      journal.recordSpoolerAccepted(jobData.jobId, { mode: 'simulation', ...deviceBinding });
      targetSpoolerMonitor.startPollingJob(jobData.jobId, printFilePath, socket, deviceBinding);
    }



  } catch (error) {
    if (stopDispatchLeaseRenewal) {
      // Keep the backend lease until its short expiry if driver handoff failed or
      // became ambiguous. Do not release a lease on an uncertain print outcome.
      stopDispatchLeaseRenewal();
      stopDispatchLeaseRenewal = null;
    }
    console.error(`❌ ERROR processing Job ${jobData.jobId}:`, error.message);
    let journalEntry = null;
    let journalReadFailed = false;
    try {
      journalEntry = journal.getJob(jobData.jobId);
    } catch (journalReadError) {
      journalReadFailed = true;
      console.error('Journal lookup failed while classifying print outcome:', journalReadError.message);
    }
    const mayHaveReachedDriver = driverHandoffAttempted ||
      journal.isCorrupted === true ||
      journalReadFailed ||
      (journalEntry && [
        'DISPATCH_INTENT',
        'DISPATCHED_TO_SPOOLER',
        'SPOOLER_ACCEPTED',
        'SPOOLING'
      ].includes(journalEntry.state));

    if (mayHaveReachedDriver) {
      socket.emit('print_physical_ambiguous', {
        jobId: jobData.jobId,
        reason: `Agent error after durable dispatch intent: ${error.message}`,
        wasSeenInQueue: false,
        ...deviceBinding
      });
    } else {
      socket.emit('print_spooler_error', {
        jobId: jobData.jobId,
        error: error.message,
        ...deviceBinding
      });
    }
    if (fs.existsSync(localFilePath)) fs.unlinkSync(localFilePath);
    if (printFilePath !== localFilePath && fs.existsSync(printFilePath)) fs.unlinkSync(printFilePath);
  }
};

// Send heartbeat every 30 seconds to keep machine online status active
setInterval(() => {
  socket.emit('heartbeat');
}, 30000);

// P4-001: Render Free Tier Keep-Alive
// Render spins down free instances after 15 mins of inactivity. 
// A raw HTTP GET request every 10 minutes ensures the server stays awake while the kiosk is online.
setInterval(async () => {
  try {
    await axios.get(`${BACKEND_URL}/api/health`);
    console.log(`📡 Keep-Alive ping sent to ${BACKEND_URL}/api/health`);
  } catch (error) {
    console.error(`⚠️  Keep-Alive ping failed: ${error.message}`);
  }
}, 10 * 60 * 1000); // 10 minutes

module.exports = {
  socket,
  discoveryModeConfig,
  dispatchAuthorizer,
  activePrintJobIds,
  printerDeviceQueue,
  processPhysicalPrintJob,
  getFleetManager: () => fleetManager,
  validatePrinter
};
