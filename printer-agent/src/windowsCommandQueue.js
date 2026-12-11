const MAX_CONCURRENT_WINDOWS_COMMANDS = 1;
const MAX_QUEUED_WINDOWS_COMMANDS = 16;
const DEFAULT_QUEUE_WAIT_TIMEOUT_MS = 15000;

let activeCommands = 0;
const pendingCommands = [];

function createQueueError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function pumpQueue() {
  while (activeCommands < MAX_CONCURRENT_WINDOWS_COMMANDS && pendingCommands.length > 0) {
    const entry = pendingCommands.shift();
    if (entry.settled) continue;
    if (entry.queueTimer) clearTimeout(entry.queueTimer);
    activeCommands += 1;
    entry.started = true;

    const finish = (error, stdout, stderr) => {
      if (entry.settled) return;
      entry.settled = true;
      activeCommands = Math.max(0, activeCommands - 1);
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
 * Serialize PowerShell subprocesses across discovery, status polling and
 * spooler inspection. This prevents concurrent CIM/PowerShell workloads from
 * starving the Agent event loop. Each command retains its own execFile timeout.
 */
function execWindowsCommand(execFile, command, args, options, callback, queueOptions = {}) {
  if (typeof execFile !== 'function') {
    const error = createQueueError('WINDOWS_COMMAND_EXEC_FILE_REQUIRED', 'A Windows command executor is required.');
    queueMicrotask(() => callback(error));
    return null;
  }

  const isPowerShell = String(command || '').toLowerCase() === 'powershell.exe';
  if (!isPowerShell) return execFile(command, args, options, callback);

  const maxQueue = Number.isInteger(queueOptions.maxQueue)
    ? Math.max(0, queueOptions.maxQueue)
    : MAX_QUEUED_WINDOWS_COMMANDS;
  const queueWaitTimeoutMs = Number.isFinite(queueOptions.queueWaitTimeoutMs)
    ? Math.max(1, queueOptions.queueWaitTimeoutMs)
    : DEFAULT_QUEUE_WAIT_TIMEOUT_MS;

  if (activeCommands >= MAX_CONCURRENT_WINDOWS_COMMANDS && pendingCommands.length >= maxQueue) {
    const error = createQueueError('WINDOWS_COMMAND_QUEUE_FULL', 'Windows printer command queue is full; command was not started.');
    queueMicrotask(() => callback(error));
    return null;
  }

  const entry = {
    execFile,
    command,
    args,
    options,
    callback,
    childProcess: null,
    queueTimer: null,
    started: false,
    settled: false
  };

  if (activeCommands >= MAX_CONCURRENT_WINDOWS_COMMANDS) {
    entry.queueTimer = setTimeout(() => {
      if (entry.started || entry.settled) return;
      entry.settled = true;
      const index = pendingCommands.indexOf(entry);
      if (index >= 0) pendingCommands.splice(index, 1);
      callback(createQueueError('WINDOWS_COMMAND_QUEUE_TIMEOUT', 'Windows printer command waited too long for an available PowerShell slot.'));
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
  DEFAULT_QUEUE_WAIT_TIMEOUT_MS
};
