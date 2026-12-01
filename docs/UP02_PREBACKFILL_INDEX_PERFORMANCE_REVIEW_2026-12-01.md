# UP-02 Pre-Backfill Index Performance Review

**Date:** 2026-12-01
**Scope:** Read-only Render Staging assessment plus isolated PostgreSQL 16.16 synthetic benchmarks
**Purpose:** Verify whether the two supporting indexes must exist before the immutable UP-02 attempt-counter migration runs.

## Executive finding

The UP-02 attempt-counter migration's Payment synchronization is highly sensitive to whether `PrintJob.paymentId` is indexed. On a synthetic 25,000-Payment / 100,000-PrintJob / 25,000-PrintHistory dataset, the unindexed Payment update was still CPU-active after 90.137 seconds and was deliberately canceled. With the two supporting indexes created first, the exact same Payment update completed in 1.481 seconds. No lock wait was observed during the unindexed run.

The index migration has therefore been moved ahead of migration 00017. The historical migration 00017 SQL remains byte-for-byte unchanged. The updated migration order is:

1. `20261120000016_add_up02_backfill_indexes`
2. `20261120000017_add_printjob_print_attempts`
3. `20261121000018_add_printjob_reserved_for_retry`
4. `20261127000017_legacy_printer_qr_bindings` (already applied in Render Staging; preserve exact name and checksum)
5. `20261128000018_legacy_printer_qr_binding_restrict_delete_actions` (already applied in Render Staging; preserve exact name and checksum)

## Read-only Render Staging facts

The Render Staging database was queried read-only. It contains 10 Payment rows, 10 PrintJob rows, and 11 PrintHistory rows. Current PrintJob statuses are 9 COMPLETED and 1 FAILED; no WAITING or PENDING_PAYMENT jobs were present. The single existing FAILED job has a PrintHistory row, so the current fail-closed migration predicate affects 1 of 1 existing FAILED jobs. This is an observed Staging impact only, not a statement about Production.

Neither `PrintJob.paymentId` nor `PrintHistory.printJobId` supporting index was present in the Staging schema at the time of the audit. The hosted `printgo-production-restore-test` database rejected external read-only access because its IP allowlist is empty. No allowlist or networking setting was changed, and no Production database was queried.

## Current Render Staging service and migration-ledger recheck — 2026-12-01

A fresh read-only Render metadata and SQL recheck returned:

- Backend service `printgo-backend-staging` tracks `fix/staging-legacy-qr-revoke-guard`; latest live deployment observed was `fe8743a364dcf15d8be58832e7c68f0b0f90f1a1` from 2026-11-29.
- Auto-Deploy is OFF (`autoDeploy=no`, `autoDeployTrigger=off`); Maintenance Mode is OFF (`maintenanceMode.enabled=false`). The service still has `npx prisma migrate deploy` as its pre-deploy command.
- Render Postgres `printgo-db-staging` is available, PostgreSQL 18, database `printgo_staging`.
- `_prisma_migrations` contains 19 successful applied entries; latest applied entry is `20261128000018_legacy_printer_qr_binding_restrict_delete_actions`.
- Both Legacy QR migrations are present in the applied ledger. The three UP-02 migrations `20261120000016_add_up02_backfill_indexes`, `20261120000017_add_printjob_print_attempts`, and `20261121000018_add_printjob_reserved_for_retry` are absent from the applied ledger and remain pending on this Staging database.
- Current row counts remain 10 Payment, 10 PrintJob and 11 PrintHistory; PrintJobs are 9 COMPLETED and 1 FAILED. Both supporting UP-02 indexes are absent.

This is a read-only recheck. Maintenance Mode being OFF means this snapshot does not establish that submissions are paused. No service setting, deployment, schema or row was changed. Production was not queried.

## Synthetic benchmark methodology

Both runs used the named local disposable PostgreSQL 16.16 database `printgo_disposable_target` on loopback port 5433. Each benchmark created its own schema inside a transaction and rolled it back. The schema contained:

- 25,000 Payment rows
- 100,000 PrintJob rows: 40,000 COMPLETED, 40,000 FAILED, 10,000 WAITING, and 10,000 PENDING_PAYMENT
- 25,000 PrintHistory rows

The tests included assertions for the 3-attempt cap, fail-closed legacy flags, and expected state-by-state backfill results. No Staging or Production data was used by either synthetic run.

## Results

### Supporting indexes absent before migration 00017

The exact checked-in migration 00017 ran its first four status backfill statements successfully. The subsequent correlated Payment aggregation remained active for 90.137 seconds and was canceled to avoid an excessive full-scan run. The live backend showed no wait event and the lock audit reported 0 waiting locks. The statement did not complete, so no full unindexed migration duration is claimed. The surrounding transaction was rolled back and the synthetic schema was verified absent afterward.

### Supporting indexes created before migration 00017

The exact new migration 00016 was executed before the exact historical migrations 00017 and 00018. Timings for key statements:

| Operation | Elapsed |
|---|---:|
| Create `PrintHistory.printJobId` index | 0.146 s |
| Create `PrintJob.paymentId` index | 0.441 s |
| 00017 COMPLETED/REFUNDED update | 1.166 s |
| 00017 PRINTING update | 0.013 s |
| 00017 FAILED update | 0.961 s |
| 00017 WAITING/PENDING_PAYMENT update | 1.104 s |
| 00017 Payment counter synchronization | 1.481 s |
| 00018 retry-reservation column/default | 0.001 s |

All assertions passed: 40,000 of 40,000 synthetic FAILED jobs were marked exhausted and legacy-unknown; every Payment counter remained at or below three. The entire transaction was rolled back and the benchmark schema was verified absent afterward.

The unindexed run's Payment update was canceled after 90.137 seconds, versus 1.481 seconds with the indexes in place. This is a lower-bound comparison, not a measured full-run speedup. The timing difference justifies creating the indexes before 00017.

## Performance and data limitations

- The benchmark is synthetic and local. It is not a Production timing estimate.
- The dataset does not model concurrent application writes, real WAL volume, production hardware, or production row distribution.
- Staging is too small (10 PrintJobs) to qualify as a representative operational dataset.
- A representative isolated copy of the target Production database remains required before rollout.
## Policy decision and authorization

On 2026-12-01, the requesting stakeholder explicitly approved proceeding with the conservative FAILED-job lockout policy described in this review. The accepted behavior is that pre-existing FAILED jobs matching the migration predicate become exhausted (printAttempts = 3) and legacy-unknown (legacyAttemptsUnknown = true), so they remain retry-blocked unless handled through the separately audited operator process. No automatic retry exception or counter reset is authorized.

This records the stakeholder's approval in the current work conversation. It does not independently verify the approver's corporate role or delegated Product/Operations authority. Where release governance requires a separate role-specific Product/Operations sign-off, that record must still be obtained. This policy approval does not authorize database migration, deployment, PR merge, or Production changes.

## Remaining gates

- The isolated Prisma upgrade rehearsal on the validated restored Staging backup completed successfully on PostgreSQL 18.7: 19 applied + 3 pending before deploy; all 3 applied; final ledger 22/22 and `prisma migrate status` up to date. Core row counts, UP-02 backfill outcomes, indexes, Legacy QR checksums and RESTRICT foreign keys were verified. See `docs/PR20_STAGING_BACKUP_UPGRADE_REHEARSAL_2026-12-01.md`.
- A representative isolated Production-scale database assessment remains required; the restored Staging clone contains only 10 PrintJobs and is not Production-scale.
- Live Staging migration/deployment remains a separate action requiring an immediate approved-window preflight and explicit release authorization. No live Staging or Production migration/deployment was performed.
