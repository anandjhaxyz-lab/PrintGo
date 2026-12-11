const MAX_CONCURRENT_WINDOWS_COMMANDS = 1;
const MAX_QUEUED_WINDOWS_COMMANDS = 16;
const DEFAULT_QUEUE_WAIT_TIMEOUT_MS = 15000;
const SLOW_COMMAND_LOG_THRESHOLD_MS = 1000;

let activeCommands = 0;
const pendingCommands = [];

function createQueueError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function normalizeLabel(label) {
  if (typeof label !== 'string') return 'powershell-command';
  const normalized = label.trim().replace(/[^A-Za-z0-9_-]/g, '').slice(0, 48);
  return normalized || 'powershell-command';
}

function reportCommandMetrics(entry, outcome, executionMs = 0) {
  const metrics = {
    label: entry.label,
    queueWaitMs: Math.max(0, (entry.startedAt || Date.now()) - entry.queuedAt),
    executionMs: Math.max(0, executionMs),
    outcome
  };

  if (typeof entry.onMetrics === 'function') {
    try {
      entry.onMetrics(metrics);
    } catch (_) {
      // Observability must never prevent a command from completing.
    }
    return;
  }

  if (
    metrics.outcome !== 'success' ||
    metrics.queueWaitMs >= SLOW_COMMAND_LOG_THRESHOLD_MS ||
    metrics.executionMs >= SLOW_COMMAND_LOG_THRESHOLD_MS
  ) {
    console.warn(
      '[WINDOWS_COMMAND_TIMING] ' +
      'label=' + metrics.label +
      ' queueWaitMs=' + metrics.queueWaitMs +
      ' executionMs=' + metrics.executionMs +
      ' outcome=' + metrics.outcome
    );
  }
}

function pumpQueue() {
  while (activeCommands < MAX_CONCURRENT_WINDOWS_COMMANDS && pendingCommands.length > 0) {
    const entry = pendingCommands.shift();
    if (entry.settled) continue;
    if (entry.queueTimer) clearTimeout(entry.queueTimer);

    activeCommands += 1;
    entry.started = true;
    entry.startedAt = Date.now();

    const finish = (error, stdout, stderr) => {
      if (entry.settled) return;
      entry.settled = true;
      activeCommands = Math.max(0, activeCommands - 1);

      const executionMs = Date.now() - entry.startedAt;
      reportCommandMetrics(entry, error ? (error.code || 'process-error') : 'success', executionMs);

      try {
        entry.callback(error, stdout, stderr);
      } finally {
        pumpQueue();
      }
    };

    try {
      entry.childProcess = entry.execFile(
        entry.command,
        entry.args,
        entry.options,
        finish
      );
    } catch (error) {
      finish(error);
    }
  }
}

/**
 * Serialize Windows PowerShell/CIM and spooler commands with bounded concurrency
 * and queue-wait limits. PowerShell execution remains subject to each command's
 * execFile timeout. Queue wait and child-process execution are measured separately.
 */
function execWindowsCommand(execFile, command, args, options, callback, queueOptions = {}) {
  const safeCallback = typeof callback === 'function' ? callback : () => {};
  if (typeof execFile !== 'function') {
    const error = createQueueError('WINDOWS_COMMAND_EXEC_FILE_REQUIRED', 'A Windows command executor is required.');
    queueMicrotask(() => safeCallback(error));
    return null;
  }

  const isPowerShell = String(command || '').toLowerCase() === 'powershell.exe';
  if (!isPowerShell) return execFile(command, args, options, safeCallback);

  const maxQueue = Number.isInteger(queueOptions.maxQueue)
    ? Math.max(0, queueOptions.maxQueue)
    : MAX_QUEUED_WINDOWS_COMMANDS;
  const queueWaitTimeoutMs = Number.isFinite(queueOptions.queueWaitTimeoutMs)
    ? Math.max(1, queueOptions.queueWaitTimeoutMs)
    : DEFAULT_QUEUE_WAIT_TIMEOUT_MS;

  const entry = {
    execFile,
    command,
    args,
    options,
    callback: safeCallback,
    childProcess: null,
    queueTimer: null,
    started: false,
    settled: false,
    queuedAt: Date.now(),
    startedAt: null,
    label: normalizeLabel(queueOptions.label),
    onMetrics: queueOptions.onMetrics
  };

  if (activeCommands >= MAX_CONCURRENT_WINDOWS_COMMANDS && pendingCommands.length >= maxQueue) {
    entry.settled = true;
    reportCommandMetrics(entry, 'WINDOWS_COMMAND_QUEUE_FULL', 0);
    queueMicrotask(() => safeCallback(createQueueError(
      'WINDOWS_COMMAND_QUEUE_FULL',
      'Windows printer command queue is full; command was not started.'
    )));
    return null;
  }

  if (activeCommands >= MAX_CONCURRENT_WINDOWS_COMMANDS) {
    entry.queueTimer = setTimeout(() => {
      if (entry.started || entry.settled) return;
      entry.settled = true;
      const index = pendingCommands.indexOf(entry);
      if (index >= 0) pendingCommands.splice(index, 1);
      reportCommandMetrics(entry, 'WINDOWS_COMMAND_QUEUE_TIMEOUT', 0);
      safeCallback(createQueueError(
        'WINDOWS_COMMAND_QUEUE_TIMEOUT',
        'Windows printer command waited too long for an available PowerShell slot.'
      ));
    }, queueWaitTimeoutMs);
  }

  pendingCommands.push(entry);
  pumpQueue();
  return entry.childProcess;
}

function getWindowsCommandQueueState() {
  return {
    active: activeCommands,
    queued: pendingCommands.filter((entry) => !entry.settled).length,
    maxConcurrent: MAX_CONCURRENT_WINDOWS_COMMANDS,
    maxQueued: MAX_QUEUED_WINDOWS_COMMANDS
  };
}

module.exports = {
  execWindowsCommand,
  getWindowsCommandQueueState,
  MAX_CONCURRENT_WINDOWS_COMMANDS,
  MAX_QUEUED_WINDOWS_COMMANDS,
  DEFAULT_QUEUE_WAIT_TIMEOUT_MS,
  SLOW_COMMAND_LOG_THRESHOLD_MS
};
