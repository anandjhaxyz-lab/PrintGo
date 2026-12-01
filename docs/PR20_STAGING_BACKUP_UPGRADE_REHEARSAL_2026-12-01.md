# PR #20 — Staging Backup Upgrade Rehearsal

**Date:** 2026-12-01 (Asia/Kolkata)
**Scope:** Local-only Prisma upgrade rehearsal on a restored copy of the Render Staging backup
**Candidate:** `6a2b48db4105a8c4bdbbc25299d0208419c0a0f5`
**Result:** PASS for the tested restored-clone upgrade path

## Source backup and restore identity

- Backup archive: `2026-12-01T12_31Z.dir.tar.gz`
- Local preserved path: `D:\PrintGo-Preservation\WP-15.8K-RESTORE-VALIDATION\2026-12-01T12_31Z.dir.tar.gz`
- SHA-256: `6A858C6B1CD666D9B6504CD0ADBDD913B3FD0DB4E006F777E6F653939F0DD587`
- The separate restore-validation report records PostgreSQL 18.7 TOC inspection, successful isolated restore, all 31 public-table row counts matched, and both Legacy QR migration checksums matching the Render Staging ledger.
- The dedicated PR20 parity clone used data directory `D:\PrintGo-Preservation\WP-15.8K-RESTORE-VALIDATION\pr20-migration-parity-rehearsal\data`.
- Database: `printgo_staging_restore_verify`; server: PostgreSQL 18.7, loopback `127.0.0.1:55440` only.

## Pre-deploy state

- Prisma found 22 migration directories in the candidate.
- The restored backup ledger contained exactly 19 successful applied migrations.
- The two Legacy QR migrations were already applied with exact expected checksums:
  - `20261127000017_legacy_printer_qr_bindings`: `37911e2face92a30cd436c0d3c992d600edf8bb37e06337998d3dcaa9b1448f8`
  - `20261128000018_legacy_printer_qr_binding_restrict_delete_actions`: `e061779c825a6842e9f2dfcbbb5177adc80f4dd456be9bba44fdf18dcda2e027`
- Prisma `migrate status` identified exactly these three pending migrations, in order:
  1. `20261120000016_add_up02_backfill_indexes`
  2. `20261120000017_add_printjob_print_attempts`
  3. `20261121000018_add_printjob_reserved_for_retry`

## Upgrade execution

- `npx prisma migrate deploy` ran against only `printgo_staging_restore_verify` on `127.0.0.1:55440`.
- All three pending migrations applied successfully.
- Final `npx prisma migrate status`: `Database schema is up to date!`
- Final `_prisma_migrations` ledger: 22 total, 22 successfully applied, 0 unfinished.

## Post-upgrade data and structural assertions

- Core row counts remained `PrintJob=10`, `Payment=10`, `PrintHistory=11`.
- PrintJob backfill:
  - `COMPLETED`: 9 rows; all 9 have `printAttempts=3`; 0 have `legacyAttemptsUnknown=true`.
  - `FAILED`: 1 row; it has `printAttempts=3` and `legacyAttemptsUnknown=true`.
- Payment counters: 9 rows have `authorizedPrintAttempts=3` and `legacyAttemptsUnknown=false`; 1 row has `authorizedPrintAttempts=3` and `legacyAttemptsUnknown=true`.
- Both pre-backfill indexes exist: `PrintHistory_printJobId_idx` and `PrintJob_paymentId_idx`.
- All three `LegacyPrinterQrBinding` foreign keys remain `ON DELETE RESTRICT`.
- The exact checksums of both pre-applied Legacy QR migrations remain unchanged.
- UP-02 application order was confirmed from the migration ledger: index migration 00016, attempt backfill 00017, retry reservation 00018.

## Cleanup and safety boundary

- The restored Staging clone server was stopped after the rehearsal; its local data directory was preserved.
- No migration was run against the live Render Staging database.
- No Production database, service, environment variable, allowlist, or deployment was changed.
- The clone is a small Staging snapshot (10 PrintJobs), not a representative Production-scale dataset.
- This PASS establishes the upgrade path against this restored Staging backup and PostgreSQL 18.7. It does not authorize applying migrations to live Staging or Production.

## Remaining release gates

- Repeat the immediate pre-migration status/data/backup checks during an approved Staging maintenance window; current live Staging Maintenance Mode is OFF.
- Obtain formal code reviews and any separate role-specific Product/Operations sign-off required by governance.
- Complete representative Production-scale migration/performance assessment.
- Complete Hyderabad physical multi-printer certification after the reviewed release candidate is staged.
- Obtain separate explicit release authorization before any Staging migration, deployment, reopening, or Production action.