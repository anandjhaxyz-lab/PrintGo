/**
 * P1-04 Journal fail-closed durability tests.
 * These tests exercise the current v2 writer and explicit-provisioning contract.
 * They intentionally do not weaken or bypass the production journal guards.
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const JobJournal = require('../../printer-agent/src/journal');

describe('P1-04: JobJournal fail-closed durability', () => {
  let tempDir;
  let journalPath;
  const testOptions = { checkKeys: false, checkSecret: false };

  const provisionFresh = () => new JobJournal(journalPath, {
    ...testOptions,
    isProvisioning: true
  });
  const openExisting = () => new JobJournal(journalPath, testOptions);
  const seedPersistedJob = (jobId = 'job_seed') => {
    const journal = provisionFresh();
    journal.recordReceived(jobId, { name: 'test.pdf' });
    return journal;
  };
  const seedAnchoredRawJournal = (raw) => {
    provisionFresh();
    fs.writeFileSync(journalPath, raw, 'utf8');
  };

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-04-journal-be-'));
    journalPath = path.join(tempDir, 'jobs.journal.json');
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test('1. Unprovisioned first run fails closed and does not create identity or journal files', () => {
    const journal = openExisting();
    expect(journal.isCorrupted).toBe(true);
    expect(journal.corruptionReason).toMatch(/Unprovisioned installation/);
    expect(journal.jobs).toEqual({});
    expect(fs.existsSync(journalPath)).toBe(false);
    expect(fs.existsSync(path.join(tempDir, '.installation_marker'))).toBe(false);
    expect(() => journal.save()).toThrow(/refusing to overwrite/);
  });

  test('2. Explicit fresh provisioning writes an installation marker and v2 records persist atomically', () => {
    const journal = provisionFresh();
    expect(journal.isCorrupted).toBe(false);
    expect(fs.existsSync(path.join(tempDir, '.installation_marker'))).toBe(true);
    expect(fs.existsSync(journalPath)).toBe(false);

    journal.recordReceived('job_v2_01', { name: 'doc1.pdf' });
    const onDisk = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
    expect(onDisk.version).toBe(2);
    expect(onDisk.jobs['job_v2_01'].state).toBe('RECEIVED');
    expect(onDisk.checksum).toBeUndefined();
  });

  test('3. Existing installation with a missing journal fails closed even when provisioning is requested', () => {
    provisionFresh();
    const journal = new JobJournal(journalPath, {
      ...testOptions,
      isProvisioning: true
    });
    expect(journal.isCorrupted).toBe(true);
    expect(journal.corruptionReason).toMatch(/journal file is missing/i);
    expect(fs.existsSync(journalPath)).toBe(false);
  });

  test('4. Existing journal without an installation marker fails closed and preserves its bytes', () => {
    const original = JSON.stringify({ version: 2, jobs: {} });
    fs.writeFileSync(journalPath, original, 'utf8');

    const journal = openExisting();
    expect(journal.isCorrupted).toBe(true);
    expect(journal.corruptionReason).toMatch(/marker is missing/i);
    expect(fs.readFileSync(journalPath, 'utf8')).toBe(original);
  });

  test('5. Corrupt installation marker fails closed without overwriting journal evidence', () => {
    seedPersistedJob();
    const markerPath = path.join(tempDir, '.installation_marker');
    fs.writeFileSync(markerPath, '{bad marker', 'utf8');
    const original = fs.readFileSync(journalPath, 'utf8');

    const journal = openExisting();
    expect(journal.isCorrupted).toBe(true);
    expect(journal.corruptionReason).toMatch(/marker exists but is corrupted/i);
    expect(fs.readFileSync(journalPath, 'utf8')).toBe(original);
  });

  test('6. Invalid JSON syntax is marked corrupt and the original bytes remain intact', () => {
    const original = '{"broken json: missing bracket';
    seedAnchoredRawJournal(original);

    const journal = openExisting();
    expect(journal.isCorrupted).toBe(true);
    expect(journal.corruptionReason).toMatch(/parse failed/i);
    expect(fs.readFileSync(journalPath, 'utf8')).toBe(original);
    expect(() => journal.save()).toThrow(/refusing to overwrite/);
  });

  test('7. Empty or truncated existing journal is marked corrupt', () => {
    const original = '   \n  ';
    seedAnchoredRawJournal(original);

    const journal = openExisting();
    expect(journal.isCorrupted).toBe(true);
    expect(journal.corruptionReason).toMatch(/empty or truncated/i);
    expect(fs.readFileSync(journalPath, 'utf8')).toBe(original);
  });

  test('8. Unsupported journal schema version fails closed', () => {
    const original = JSON.stringify({ version: 999, jobs: {} });
    seedAnchoredRawJournal(original);

    const journal = openExisting();
    expect(journal.isCorrupted).toBe(true);
    expect(journal.corruptionReason).toMatch(/Unsupported journal schema version: 999/);
    expect(fs.readFileSync(journalPath, 'utf8')).toBe(original);
  });

  test('9. Malformed jobs collection fails closed', () => {
    const original = JSON.stringify({ version: 2, jobs: [] });
    seedAnchoredRawJournal(original);

    const journal = openExisting();
    expect(journal.isCorrupted).toBe(true);
    expect(journal.corruptionReason).toMatch(/jobs collection is malformed/i);
    expect(fs.readFileSync(journalPath, 'utf8')).toBe(original);
  });

  test('10. Legacy v0 journal loads without rewriting historical evidence during startup', () => {
    provisionFresh();
    const legacy = {
      job_legacy_1: {
        jobId: 'job_legacy_1',
        state: 'DISPATCHED_TO_SPOOLER',
        printerName: 'Epson L6460',
        history: [{ state: 'RECEIVED' }, { state: 'DISPATCHED_TO_SPOOLER' }]
      }
    };
    const original = JSON.stringify(legacy, null, 2);
    fs.writeFileSync(journalPath, original, 'utf8');

    const journal = openExisting();
    expect(journal.isCorrupted).toBe(false);
    expect(journal.hasJob('job_legacy_1')).toBe(true);
    expect(journal.getJob('job_legacy_1').state).toBe('DISPATCHED_TO_SPOOLER');
    expect(fs.readFileSync(journalPath, 'utf8')).toBe(original);

    journal.save();
    const upgraded = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
    expect(upgraded.version).toBe(2);
    expect(upgraded.jobs.job_legacy_1.state).toBe('DISPATCHED_TO_SPOOLER');
  });

  test('11. Version 1 journal is readable in place and only upgraded on a later save', () => {
    provisionFresh();
    const v1 = {
      version: 1,
      checksum: 'legacy-checksum-field-is-not-required-by-current-reader',
      jobs: {
        job_v1: { jobId: 'job_v1', state: 'RECEIVED' }
      }
    };
    const original = JSON.stringify(v1);
    fs.writeFileSync(journalPath, original, 'utf8');

    const journal = openExisting();
    expect(journal.isCorrupted).toBe(false);
    expect(journal.hasJob('job_v1')).toBe(true);
    expect(fs.readFileSync(journalPath, 'utf8')).toBe(original);

    journal.save();
    expect(JSON.parse(fs.readFileSync(journalPath, 'utf8')).version).toBe(2);
  });

  test('12. Atomic write failure surfaces JournalPersistenceError and preserves last committed state', () => {
    const journal = seedPersistedJob('job_safe_01');
    const committedBytes = fs.readFileSync(journalPath, 'utf8');

    jest.spyOn(fs, 'openSync').mockImplementationOnce(() => {
      throw new Error('ENOSPC: no space left on device');
    });

    expect(() => {
      journal.recordDispatched('job_safe_01', { printerName: 'Epson' });
    }).toThrow(JobJournal.JournalPersistenceError);

    expect(fs.readFileSync(journalPath, 'utf8')).toBe(committedBytes);
    jest.restoreAllMocks();
    const restored = openExisting();
    expect(restored.getJob('job_safe_01').state).toBe('RECEIVED');
  });

  test('13. Atomic fsync failure removes the partial temp file and preserves the last durable journal', () => {
    const journal = seedPersistedJob('job_fsync_safe');
    const originalBytes = fs.readFileSync(journalPath);

    jest.spyOn(fs, 'fsyncSync').mockImplementationOnce(() => {
      const error = new Error('EIO: injected fsync failure');
      error.code = 'EIO';
      throw error;
    });

    expect(() => {
      journal.recordDispatched('job_fsync_safe', { printerName: 'Epson' });
    }).toThrow(JobJournal.JournalPersistenceError);

    expect(fs.readFileSync(journalPath)).toEqual(originalBytes);
    expect(fs.readdirSync(tempDir).filter((name) =>
      name.startsWith('jobs.journal.json.tmp.')
    )).toEqual([]);

    jest.restoreAllMocks();
    expect(openExisting().getJob('job_fsync_safe').state).toBe('RECEIVED');
  });

  test('14. Startup removes only stale journal and marker temp files', () => {
    seedPersistedJob('job_temp_cleanup');

    const staleJournalTemp = path.join(tempDir, 'jobs.journal.json.tmp.stale');
    const freshJournalTemp = path.join(tempDir, 'jobs.journal.json.tmp.fresh');
    const staleMarkerTemp = path.join(tempDir, '.installation_marker.tmp.stale');
    const unrelatedFile = path.join(tempDir, 'operator-notes.txt');

    for (const file of [staleJournalTemp, freshJournalTemp, staleMarkerTemp, unrelatedFile]) {
      fs.writeFileSync(file, 'test-temp-file');
    }

    const oldTime = new Date(Date.now() - 30000);
    fs.utimesSync(staleJournalTemp, oldTime, oldTime);
    fs.utimesSync(staleMarkerTemp, oldTime, oldTime);

    const journal = openExisting();

    expect(journal.isCorrupted).toBe(false);
    expect(fs.existsSync(staleJournalTemp)).toBe(false);
    expect(fs.existsSync(staleMarkerTemp)).toBe(false);
    expect(fs.existsSync(freshJournalTemp)).toBe(true);
    expect(fs.existsSync(unrelatedFile)).toBe(true);
  });

  test('15. Startup recovery marks in-flight dispatch ambiguous and preserves completed terminal evidence', () => {
    const journal1 = seedPersistedJob('job_inflight_1');
    journal1.recordDispatched('job_inflight_1', { printerName: 'Epson' });
    journal1.recordReceived('job_completed_1');
    journal1.recordDispatched('job_completed_1', { printerName: 'Epson' });
    journal1.recordCompleted('job_completed_1');
    journal1.recordReceived('job_acknowledged_1');
    journal1.recordDispatched('job_acknowledged_1', { printerName: 'Epson' });
    journal1.recordCompleted('job_acknowledged_1');
    journal1.recordAcknowledged('job_acknowledged_1');

    const journal2 = openExisting();
    journal2.recoverOnStartup();
    const restored = openExisting();

    const entry = restored.getJob('job_inflight_1');
    expect(entry.state).toBe('AMBIGUOUS_REQUIRES_OPERATOR_REVIEW');
    expect(entry.history.some((item) =>
      item.state === 'AMBIGUOUS_REQUIRES_OPERATOR_REVIEW'
    )).toBe(true);
    expect(restored.getReplayDisposition('job_inflight_1')).toBe('AMBIGUOUS');
    expect(restored.getJob('job_completed_1').state).toBe('COMPLETED_LOCALLY');
    expect(restored.getReplayDisposition('job_completed_1')).toBe('COMPLETED');
    expect(restored.getJob('job_acknowledged_1').state).toBe('ACKNOWLEDGED');
    expect(restored.getReplayDisposition('job_acknowledged_1')).toBe('COMPLETED');
  });

  test('16. Ambiguous dispatch remains locked against replay after a second restart', () => {
    const journal1 = seedPersistedJob('job_ambig_test');
    journal1.recordDispatched('job_ambig_test');
    journal1.recoverOnStartup();

    const journal2 = openExisting();
    expect(journal2.isCorrupted).toBe(false);
    expect(journal2.getJob('job_ambig_test').state).toBe('AMBIGUOUS_REQUIRES_OPERATOR_REVIEW');
    expect(journal2.getReplayDisposition('job_ambig_test')).toBe('AMBIGUOUS');

    journal2.recoverOnStartup();
    const journal3 = openExisting();
    expect(journal3.getJob('job_ambig_test').state).toBe('AMBIGUOUS_REQUIRES_OPERATOR_REVIEW');
    expect(journal3.getReplayDisposition('job_ambig_test')).toBe('AMBIGUOUS');
  });

  test('14. Ambiguous jobs remain durably marked for operator review after another restart', () => {
    const journal1 = seedPersistedJob('job_ambig_test');
    journal1.recordDispatched('job_ambig_test');
    journal1.recoverOnStartup();

    const journal2 = openExisting();
    expect(journal2.isCorrupted).toBe(false);
    expect(journal2.getJob('job_ambig_test').state).toBe('AMBIGUOUS_REQUIRES_OPERATOR_REVIEW');
  });
});
