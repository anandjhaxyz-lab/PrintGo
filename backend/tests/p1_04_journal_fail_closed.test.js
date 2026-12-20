/**
 * Automated Test Suite: P1-04 Journal Fail-Open Remediation & Fail-Closed Durability (Backend Suite Mirror)
 *
 * Imports printer-agent/src/journal directly into backend test runner.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const JobJournal = require('../../printer-agent/src/journal');

describe('P1-04: JobJournal Fail-Closed Durability & Safety (Backend Mirror)', () => {
  let tempDir;
  let journalPath;
  let markerPath;
  let keysDir;
  let secretPath;

  const provOptions = () => ({
    markerPath,
    keysDir,
    secretPath,
    isProvisioning: true,
    checkKeys: false,
    checkSecret: false
  });

  const runtimeOptions = () => ({
    markerPath,
    keysDir,
    secretPath,
    checkKeys: false,
    checkSecret: false
  });

  const ensureValidMarker = (installationId = 'test-installation-01') => {
    fs.writeFileSync(markerPath, JSON.stringify({
      installationId,
      schemaVersion: 2
    }), 'utf8');
  };

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-04-journal-be-'));
    journalPath = path.join(tempDir, 'jobs.journal.json');
    markerPath = path.join(tempDir, '.installation_marker');
    keysDir = path.join(tempDir, 'keys');
    secretPath = path.join(tempDir, '.journal_secret');
    fs.mkdirSync(keysDir, { recursive: true });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (tempDir && fs.existsSync(tempDir)) {
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch (_) {}
    }
  });

  test('1. First-run missing journal with explicit provisioning creates installation marker and clean v2 journal on first save', () => {
    expect(fs.existsSync(journalPath)).toBe(false);

    const journal = new JobJournal(journalPath, provOptions());
    expect(journal.isCorrupted).toBe(false);
    expect(journal.jobs).toEqual({});
    expect(fs.existsSync(markerPath)).toBe(true);

    journal.recordReceived('job_init_01');
    expect(fs.existsSync(journalPath)).toBe(true);

    const onDisk = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
    expect(onDisk.version).toBe(2);
    expect(onDisk.jobs['job_init_01'].state).toBe('RECEIVED');
  });

  test('2. Valid current journal loads and survives restart with identity marker', () => {
    const journal1 = new JobJournal(journalPath, provOptions());
    journal1.recordReceived('job_v1_01', { name: 'doc1.pdf' });
    journal1.recordDispatched('job_v1_01', { printerDeviceId: 'dev_1', windowsPrinterName: 'Epson L6460' });

    const journal2 = new JobJournal(journalPath, runtimeOptions());
    expect(journal2.isCorrupted).toBe(false);
    expect(journal2.hasJob('job_v1_01')).toBe(true);
    expect(journal2.isDispatched('job_v1_01')).toBe(true);
    expect(journal2.getJob('job_v1_01').state).toBe('DISPATCH_INTENT');
  });

  test('3. Legacy v0 journal format loads with marker, preserves all records, and upgrades to v2 on next save', () => {
    ensureValidMarker();
    const legacyData = {
      'job_legacy_1': {
        jobId: 'job_legacy_1',
        state: 'DISPATCHED_TO_SPOOLER',
        receivedAt: '2026-11-12T00:00:00.000Z',
        dispatchedAt: '2026-11-12T00:01:00.000Z',
        printerName: 'Epson L6460',
        history: [{ state: 'RECEIVED' }, { state: 'DISPATCHED_TO_SPOOLER' }]
      },
      'job_legacy_2': {
        jobId: 'job_legacy_2',
        state: 'COMPLETED_LOCALLY',
        receivedAt: '2026-11-12T00:05:00.000Z',
        completedAt: '2026-11-12T00:06:00.000Z',
        history: [{ state: 'RECEIVED' }, { state: 'COMPLETED_LOCALLY' }]
      }
    };
    fs.writeFileSync(journalPath, JSON.stringify(legacyData, null, 2), 'utf8');

    const journal = new JobJournal(journalPath, runtimeOptions());
    expect(journal.isCorrupted).toBe(false);
    expect(journal.hasJob('job_legacy_1')).toBe(true);
    expect(journal.hasJob('job_legacy_2')).toBe(true);
    expect(journal.isDispatched('job_legacy_1')).toBe(true);
    expect(journal.isDispatched('job_legacy_2')).toBe(true);

    journal.save();
    const migratedDisk = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
    expect(migratedDisk.version).toBe(2);
    expect(migratedDisk.jobs['job_legacy_1'].state).toBe('DISPATCHED_TO_SPOOLER');
    expect(migratedDisk.jobs['job_legacy_2'].state).toBe('COMPLETED_LOCALLY');
  });

  test('4. Invalid JSON syntax fails closed (isCorrupted=true, preserves disk, blocks writes)', () => {
    ensureValidMarker();
    fs.writeFileSync(journalPath, '{"broken json: missing bracket', 'utf8');

    const journal = new JobJournal(journalPath, runtimeOptions());
    expect(journal.isCorrupted).toBe(true);
    expect(journal.getReplayDisposition('any_job')).toBe('AMBIGUOUS');
    expect(() => journal.save()).toThrow(/corrupted/);
    expect(fs.readFileSync(journalPath, 'utf8')).toBe('{"broken json: missing bracket');
  });

  test('5. Truncated or empty existing journal file fails closed', () => {
    ensureValidMarker();
    fs.writeFileSync(journalPath, '   \n  ', 'utf8');

    const journal = new JobJournal(journalPath, runtimeOptions());
    expect(journal.isCorrupted).toBe(true);
    expect(journal.corruptionReason).toMatch(/empty or truncated/i);
    expect(journal.getReplayDisposition('any_job')).toBe('AMBIGUOUS');
  });

  test('6. Unsupported journal version fails closed', () => {
    ensureValidMarker();
    const invalidVersion = {
      version: 999,
      checksum: 'abc',
      jobs: {}
    };
    fs.writeFileSync(journalPath, JSON.stringify(invalidVersion), 'utf8');

    const journal = new JobJournal(journalPath, runtimeOptions());
    expect(journal.isCorrupted).toBe(true);
    expect(journal.corruptionReason).toMatch(/Unsupported journal schema version/);
    expect(journal.getReplayDisposition('any_job')).toBe('AMBIGUOUS');
  });

  test('7. Malformed jobs collection fails closed (isCorrupted=true) and refuses overwrite', () => {
    ensureValidMarker();
    const tamperedData = {
      version: 2,
      jobs: ['invalid-array-not-object']
    };
    fs.writeFileSync(journalPath, JSON.stringify(tamperedData), 'utf8');

    const journal = new JobJournal(journalPath, runtimeOptions());
    expect(journal.isCorrupted).toBe(true);
    expect(journal.corruptionReason).toMatch(/malformed/i);
    expect(() => journal.save()).toThrow(/corrupted/);
  });

  test('8. Write failure propagates JournalPersistenceError to callers without corrupting journal', () => {
    const journal = new JobJournal(journalPath, provOptions());
    journal.recordReceived('job_safe_01');

    jest.spyOn(fs, 'openSync').mockImplementationOnce(() => {
      throw new Error('ENOSPC: no space left on device');
    });

    expect(() => {
      journal.recordDispatched('job_safe_01', { printerDeviceId: 'dev_1', windowsPrinterName: 'Epson' });
    }).toThrow(JobJournal.JournalPersistenceError);

    const restored = new JobJournal(journalPath, runtimeOptions());
    expect(restored.isCorrupted).toBe(false);
    expect(restored.hasJob('job_safe_01')).toBe(true);
    expect(restored.getJob('job_safe_01').state).toBe('RECEIVED');
  });

  test('9. Atomic persistence cleans up temporary files on write failure', () => {
    const journal = new JobJournal(journalPath, provOptions());

    jest.spyOn(fs, 'fsyncSync').mockImplementationOnce(() => {
      throw new Error('EIO: I/O disk hardware error during fsync');
    });

    expect(() => {
      journal.recordReceived('job_io_err');
    }).toThrow(JobJournal.JournalPersistenceError);

    const files = fs.readdirSync(tempDir);
    const tmpFiles = files.filter(f => f.includes('.tmp.'));
    expect(tmpFiles).toHaveLength(0);
  });

  test('10. Crash between temporary write and rename leaves original file 100% intact', () => {
    const journal = new JobJournal(journalPath, provOptions());
    journal.recordReceived('job_survivor');

    const strayTmp = path.join(tempDir, '.jobs.journal.json.tmp.12345.999.abcd');
    fs.writeFileSync(strayTmp, 'half written garbage', 'utf8');

    const reloaded = new JobJournal(journalPath, runtimeOptions());
    expect(reloaded.isCorrupted).toBe(false);
    expect(reloaded.hasJob('job_survivor')).toBe(true);
    expect(reloaded.getJob('job_survivor').state).toBe('RECEIVED');
  });

  test('11. Restart with in-flight jobs marks them AMBIGUOUS_REQUIRES_OPERATOR_REVIEW', () => {
    const journal1 = new JobJournal(journalPath, provOptions());
    journal1.recordReceived('job_inflight_1');
    journal1.recordDispatched('job_inflight_1', { printerDeviceId: 'dev_1', windowsPrinterName: 'Epson' });

    journal1.recordReceived('job_done_2');
    journal1.recordDispatched('job_done_2', { printerDeviceId: 'dev_1', windowsPrinterName: 'Epson' });
    journal1.recordCompleted('job_done_2', { printerDeviceId: 'dev_1', windowsPrinterName: 'Epson', wasSeenInQueue: true });

    const journal2 = new JobJournal(journalPath, runtimeOptions());
    journal2.recoverOnStartup();

    const inflightJob = journal2.getJob('job_inflight_1');
    expect(inflightJob.state).toBe('AMBIGUOUS_REQUIRES_OPERATOR_REVIEW');
    expect(journal2.getReplayDisposition('job_inflight_1')).toBe('AMBIGUOUS');

    const completedJob = journal2.getJob('job_done_2');
    expect(completedJob.state).toBe('COMPLETED_LOCALLY');
    expect(journal2.getReplayDisposition('job_done_2')).toBe('COMPLETED');
  });

  test('12. Ambiguous jobs block automatic reprinting in idempotency / replay guard', () => {
    const journal = new JobJournal(journalPath, provOptions());
    journal.recordDispatched('job_ambig_test');
    journal.recoverOnStartup();

    expect(journal.getReplayDisposition('job_ambig_test')).toBe('AMBIGUOUS');

    const job = journal.getJob('job_ambig_test');
    expect(job.state).toBe('AMBIGUOUS_REQUIRES_OPERATOR_REVIEW');
  });

  test('13. Corrupt journal root flags corrupted state cleanly and fails closed', () => {
    ensureValidMarker();
    fs.writeFileSync(journalPath, '["not-an-object"]', 'utf8');

    const journal = new JobJournal(journalPath, runtimeOptions());
    expect(journal.isCorrupted).toBe(true);
    expect(journal.getReplayDisposition('any_job')).toBe('AMBIGUOUS');
  });

  describe('P1-04 Installation Anchor & Crash-Recovery Fail-Closed Tests (Backend Mirror)', () => {
    test('14. Unprovisioned missing journal without isProvisioning=true fails closed', () => {
      expect(fs.existsSync(journalPath)).toBe(false);
      const journal = new JobJournal(journalPath, runtimeOptions());
      expect(journal.isCorrupted).toBe(true);
      expect(journal.corruptionReason).toMatch(/Unprovisioned installation/);
      expect(journal.getReplayDisposition('job_1')).toBe('AMBIGUOUS');
    });

    test('15. Existing installation marker with missing journal fails closed without forceReprovision', () => {
      ensureValidMarker();
      expect(fs.existsSync(journalPath)).toBe(false);

      const journal = new JobJournal(journalPath, provOptions());
      expect(journal.isCorrupted).toBe(true);
      expect(journal.corruptionReason).toMatch(/journal file is missing/i);
      expect(fs.existsSync(journalPath)).toBe(false);
    });

    test('16. Existing journal without installation marker fails closed', () => {
      fs.writeFileSync(journalPath, JSON.stringify({ version: 2, jobs: {} }), 'utf8');
      expect(fs.existsSync(markerPath)).toBe(false);

      const journal = new JobJournal(journalPath, runtimeOptions());
      expect(journal.isCorrupted).toBe(true);
      expect(journal.corruptionReason).toMatch(/installation marker is missing/i);
    });

    test('17. Corrupted installation marker fails closed and refuses overwrite', () => {
      fs.writeFileSync(markerPath, '{corrupted marker json', 'utf8');
      fs.writeFileSync(journalPath, JSON.stringify({ version: 2, jobs: {} }), 'utf8');

      const journal = new JobJournal(journalPath, runtimeOptions());
      expect(journal.isCorrupted).toBe(true);
      expect(journal.corruptionReason).toMatch(/Installation marker exists but is corrupted/);
      expect(() => journal.save()).toThrow(/corrupted/);
    });

    test('18. Corrupt entry inside loaded journal fails closed in getReplayDisposition', () => {
      ensureValidMarker();
      fs.writeFileSync(journalPath, JSON.stringify({
        version: 2,
        jobs: { bad_entry: { jobId: 'bad_entry' } } // missing state
      }), 'utf8');

      const journal = new JobJournal(journalPath, runtimeOptions());
      expect(journal.isCorrupted).toBe(false);
      expect(journal.getReplayDisposition('bad_entry')).toBe('AMBIGUOUS');
    });

    test('19. Valid provisioning startup with no prior files initializes clean state without leaving temp files', () => {
      expect(fs.existsSync(journalPath)).toBe(false);
      const journal = new JobJournal(journalPath, provOptions());
      expect(journal.isCorrupted).toBe(false);
      expect(journal.jobs).toEqual({});
      expect(fs.existsSync(markerPath)).toBe(true);
    });

    test('20. Force-reprovision resets marker cleanly when explicitly authorized', () => {
      ensureValidMarker('old-inst');
      const journal = new JobJournal(journalPath, {
        ...provOptions(),
        forceReprovision: true
      });
      expect(journal.isCorrupted).toBe(false);
      expect(journal.jobs).toEqual({});
    });

    test('21. Startup cleanup removes stale temporary files while preserving clean state', () => {
      const staleTmp = path.join(tempDir, `${path.basename(journalPath)}.tmp.99999_abcd`);
      fs.writeFileSync(staleTmp, 'stale temporary data', 'utf8');
      const past = new Date(Date.now() - 20000);
      fs.utimesSync(staleTmp, past, past);

      const journal = new JobJournal(journalPath, provOptions());
      expect(journal.isCorrupted).toBe(false);
      expect(fs.existsSync(staleTmp)).toBe(false);
      expect(journal.jobs).toEqual({});
    });

    test('22. Recovered SPOOLER_ACCEPTED and DISPATCHED_TO_SPOOLER jobs remain AMBIGUOUS across restart', () => {
      ensureValidMarker();
      fs.writeFileSync(journalPath, JSON.stringify({
        version: 2,
        jobs: {
          job_spooler_recov: {
            jobId: 'job_spooler_recov',
            state: 'SPOOLER_ACCEPTED',
            receivedAt: '2026-11-13T00:00:00.000Z',
            history: [{ state: 'RECEIVED' }, { state: 'SPOOLER_ACCEPTED' }]
          },
          job_dispatched_recov: {
            jobId: 'job_dispatched_recov',
            state: 'DISPATCHED_TO_SPOOLER',
            receivedAt: '2026-11-13T00:00:00.000Z',
            history: [{ state: 'RECEIVED' }, { state: 'DISPATCHED_TO_SPOOLER' }]
          }
        }
      }), 'utf8');

      const journal = new JobJournal(journalPath, runtimeOptions());
      journal.recoverOnStartup();

      expect(journal.getJob('job_spooler_recov').state).toBe('AMBIGUOUS_REQUIRES_OPERATOR_REVIEW');
      expect(journal.getJob('job_dispatched_recov').state).toBe('AMBIGUOUS_REQUIRES_OPERATOR_REVIEW');
      expect(journal.getReplayDisposition('job_spooler_recov')).toBe('AMBIGUOUS');
      expect(journal.getReplayDisposition('job_dispatched_recov')).toBe('AMBIGUOUS');
    });
  });
});
