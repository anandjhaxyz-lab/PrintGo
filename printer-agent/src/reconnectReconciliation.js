'use strict';

/**
 * Extracts completion provenance (simulation vs physical spooler/Event 307) from
 * a durable journal entry without losing `mode: 'simulation'` across transitions.
 */
function getJournalCompletionMetadata(entry) {
  if (!entry || typeof entry !== 'object') {
    return { isSimulation: false, completionEvidence: null, wasSeenInQueue: undefined };
  }

  const history = Array.isArray(entry.history) ? entry.history : [];
  const completedSteps = history.filter((h) => h && h.state === 'COMPLETED_LOCALLY');
  const latestCompleted = completedSteps.length > 0 ? completedSteps[completedSteps.length - 1] : null;
  const hasSimulationCompletion =
    entry.details?.mode === 'simulation' ||
    completedSteps.some((h) => h.details?.mode === 'simulation');

  if (hasSimulationCompletion) {
    return {
      isSimulation: true,
      completionEvidence: null,
      wasSeenInQueue: undefined
    };
  }

  const details = latestCompleted?.details || entry.details || {};
  return {
    isSimulation: false,
    completionEvidence: typeof details.completionEvidence === 'string' && details.completionEvidence
      ? details.completionEvidence
      : null,
    wasSeenInQueue: typeof details.wasSeenInQueue === 'boolean' ? details.wasSeenInQueue : undefined
  };
}

/**
 * Builds the `print_physical_success` socket payload for a locally completed
 * journal entry while preserving simulation-mode and physical evidence metadata.
 */
function buildCompletedSuccessPayload({ jobId, entry, deviceBinding = {}, baseFields = {} }) {
  const completionMeta = getJournalCompletionMetadata(entry);
  return {
    jobId,
    ...baseFields,
    ...(completionMeta.isSimulation
      ? { mode: 'simulation' }
      : {
          ...(completionMeta.completionEvidence ? { completionEvidence: completionMeta.completionEvidence } : {}),
          ...(typeof completionMeta.wasSeenInQueue === 'boolean' ? { wasSeenInQueue: completionMeta.wasSeenInQueue } : {})
        }),
    ...deviceBinding
  };
}

/**
 * Handles duplicate `physical_print_job` replay using durable journal state.
 * Fails closed on ambiguous/corrupted entries and preserves simulation provenance
 * so backend UP-03 guards cannot confuse simulation completions with real prints.
 */
function handleDuplicatePhysicalJobReplay({ jobData, journal, socket, deviceBinding = {} }) {
  const existingJournalEntry = journal.getJob(jobData.jobId);
  const replayDisposition = journal.getReplayDisposition(jobData.jobId);

  if (replayDisposition === 'COMPLETED') {
    console.warn(`⚠️ IDEMPOTENCY GUARD: Job ${jobData.jobId} has durable local completion evidence. Refusing duplicate physical print.`);
    socket.emit(
      'print_physical_success',
      buildCompletedSuccessPayload({
        jobId: jobData.jobId,
        entry: existingJournalEntry,
        deviceBinding,
        baseFields: { alreadyDispatched: true }
      })
    );
    return { handled: true, disposition: 'COMPLETED' };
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
    return { handled: true, disposition: 'AMBIGUOUS' };
  }

  return { handled: false, disposition: replayDisposition };
}

/**
 * Reconciles backend `PRINTING` jobs upon Agent Socket.IO reconnect.
 * Defers active in-flight jobs running in the live process without reporting
 * false ambiguity, while failing closed on ambiguous or unverified states.
 */
function processReconcileActiveJobs({
  requestId,
  jobIds = [],
  jobBindings = {},
  journal,
  socket,
  isJobActive = () => false
}) {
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
    } else if (entry && ['COMPLETED_LOCALLY', 'ACKNOWLEDGED'].includes(entry.state)) {
      console.log(`📡 Reporting existing completion evidence for Job ${jobId} (state: ${entry.state})`);
      socket.emit(
        'print_physical_success',
        buildCompletedSuccessPayload({
          jobId,
          entry,
          deviceBinding: binding,
          baseFields: {
            requestId,
            reconciled: true,
            dispatchedAt: entry.dispatchedAt || entry.dispatchIntentAt,
            completedAt: entry.completedAt
          }
        })
      );
    } else if (isJobActive(jobId)) {
      console.log(`⏳ Job ${jobId} is actively executing/polling in current Agent process; deferring outcome to live monitor.`);
    } else if (!entry) {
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
      console.log(`📡 Job ${jobId} was received but never dispatched to spooler locally.`);
      socket.emit('job_reconciliation_report', {
        requestId,
        jobId,
        status: 'NOT_DISPATCHED',
        ...binding
      });
    } else if (entry.state === 'DISPATCH_INTENT') {
      console.warn(`⚠️ AMBIGUOUS DISPATCH: Job ${jobId} crashed during driver dispatch intent.`);
      socket.emit('print_physical_ambiguous', {
        jobId,
        requestId,
        reason: 'Agent crashed during driver dispatch intent window (unconfirmed spooler handoff)',
        wasSeenInQueue: false,
        ...binding
      });
    } else if (['SPOOLER_ACCEPTED', 'DISPATCHED_TO_SPOOLER', 'SPOOLING', 'AMBIGUOUS_REQUIRES_OPERATOR_REVIEW'].includes(entry.state)) {
      console.log(`📡 Job ${jobId} has uncertain physical completion (${entry.state}). Reporting AMBIGUOUS.`);
      socket.emit('print_physical_ambiguous', {
        jobId,
        requestId,
        reason: `Spooler accepted job before agent restart (${entry.state}); physical clearance unverified`,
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
}

module.exports = {
  getJournalCompletionMetadata,
  buildCompletedSuccessPayload,
  handleDuplicatePhysicalJobReplay,
  processReconcileActiveJobs
};
