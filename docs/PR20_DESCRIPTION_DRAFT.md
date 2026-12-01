## Relationship to PR #19 and change scope

This is the safety follow-up for [PR #19](https://github.com/anandjhaxyz-lab/PrintGo/pull/19), targeting branch fix/multi-printer-release-blockers.

**Latest verified code-bearing PR snapshot (2026-12-01):** PR #20 is open, draft and unmerged. The last fully CI-verified code-bearing head is `8f646723f53bf509b6dc5e6f55e7cdf4140c296b`, based on `811f24f252039698bed521d47b62511a9dd527cc`; that snapshot contained 26 commits and 56 changed files. GitHub Actions run #360 passed all three jobs on that exact head. Subsequent branch updates in this section are documentation-only; no application source or migration SQL changed. No formal reviews or review threads are recorded. The PR remains a draft.

## Summary

Hardens ambiguous physical print outcomes, Cashfree refund idempotency, timer-triggered reconciliation correlation, transaction-wide print-attempt accounting, legacy attempt backfill, operator retry ownership, Windows Printer Agent single-instance enforcement, and audited legacy machine-QR aliases to exact physical printers.

## Implementation

### 1. Legacy QR alias safety (Staging migration identities 20261127000017 / 20261128000018)
- Adds a permanent, audited LegacyPrinterQrBinding from a historical machine-level QR to one exact approved physical PrinterDevice.
- Only SUPERADMIN can approve or revoke, with a mandatory operator reason; revoked bindings remain tombstones and cannot be rebound.
- Approval accepts only an unbound legacy QR or its exact same-machine Phase 1 discovery placeholder, and never overrides a real child-device QR.
- Customer session and signed token bind to the approved device; public metadata and availability use device-scoped telemetry and fail closed.
- Legacy alias resolution remains gated by ENABLE_MULTI_PRINTER_DISPATCH.

### 2. Ambiguous print and reconciliation safety
- Stuck PRINTING jobs remain locked for reconciliation rather than being automatically marked failed and refunded.
- Uncertain post-dispatch outcomes do not trigger automatic reprint or refund.
- Timer-triggered reconciliation requests are registered on authenticated machine sockets before emission, with scope checks, expiry, replay protection, and disconnect cleanup.
- Spooler clearance requires positive observation of the exact job in its queue. Queue clearance is not proof of mechanical paper ejection.

### 3. Cashfree refund idempotency
- Persisted gatewayRefundId is reused across retries.
- Duplicate gateway responses are reconciled against the same refund identity.
- Uncertain gateway outcomes remain PROCESSING, with blind retry suppressed pending reconciliation.

### 4. UP-02 - transaction-wide three-attempt limit
- Historical Migration 00017 adds Payment-level and PrintJob-level attempt counters plus legacy-uncertainty flags.
- Payment attempt reservation and the WAITING -> PRINTING PrintJob claim occur in one PostgreSQL transaction. A failed claim rolls back the reservation.
- Sibling PrintJobs sharing one Payment consume a shared maximum of three authorized attempts.
- Legacy backfill is intentionally conservative:
  - COMPLETED / REFUNDED: attempts set to 3.
  - PRINTING: attempts set to 3 and legacy history marked unknown.
  - FAILED: attempts set to 3 and legacy history marked unknown when PrintHistory exists or createdAt < NOW(). Consequently, practically all pre-existing FAILED rows will be sealed at migration time, including rows without PrintHistory.
  - WAITING / PENDING_PAYMENT with PrintHistory: attempts set to 3 and legacy history marked unknown.
  - WAITING / PENDING_PAYMENT without PrintHistory: remain at zero.
- Payment counters are synchronized from related PrintJob counters, capped at three.

### 5. UP-02 - authorized retry reservation ownership (historical Migration 00018)
- Adds PrintJob.reservedForRetry, defaulting existing rows to false.
- An operator retry sets the flag when atomically moving FAILED -> WAITING.
- The stranded-job reconciler uses the per-job marker to identify the authorized retry.
- The queue transaction reserves the Payment attempt, claims WAITING -> PRINTING, increments the PrintJob counter, and clears the marker atomically.

### 6. UP-05 - Windows Agent singleton
- Implements the exact global mutex Global
EOX_UniversalPrintAgent_Running.
- A secondary Agent process fails closed before operational socket or printer initialization.
- The helper retains the OS mutex for the Agent lifetime; the Agent fails closed if the helper unexpectedly exits.

### 7. Operator resolution and journal safety
- Manual resolution requires at least 10 non-whitespace characters in the operator reason, enforced server-side and recorded in the audit trail.
- Corrupt, missing, or unsupported Agent journal evidence fails closed and cannot be treated as proof of NOT_DISPATCHED.

## Database migration and legacy behavior

Includes five migrations, ordered by their complete timestamped names:

1. `20261120000016_add_up02_backfill_indexes`
2. `20261120000017_add_printjob_print_attempts`
3. `20261121000018_add_printjob_reserved_for_retry`
4. `20261127000017_legacy_printer_qr_bindings`
5. `20261128000018_legacy_printer_qr_binding_restrict_delete_actions`

The Legacy QR migration names above (items 4 and 5) are already present in Render Staging history from earlier work. This PR preserves their exact original SQL bytes and checksums so Prisma can recognize and skip them. The first three migrations are the UP-02 index, attempt-counter and retry-reservation migrations; they have not been applied to Staging or Production. The supporting indexes deliberately run before the attempt-counter backfill so the Payment aggregation can use `PrintJob.paymentId` rather than repeatedly scan PrintJob. See docs/AMBIGUOUS_PRINT_AND_REFUND_SAFETY_SPECIFICATION.md for the backfill behavior and rollout safeguards.

**No Staging or Production migration was executed by this PR.** Any pending migration requires separate review, backup verification, and explicit authorization.

### Current Render Staging read-only recheck — 2026-12-01

- Backend service `printgo-backend-staging` currently tracks `fix/staging-legacy-qr-revoke-guard`; latest live deploy observed is commit `fe8743a364dcf15d8be58832e7c68f0b0f90f1a1` (2026-11-29).
- Auto-Deploy is OFF (`autoDeploy=no`, `autoDeployTrigger=off`). Maintenance Mode is currently OFF (`maintenanceMode.enabled=false`); this is not evidence that customer intake is paused. Pre-deploy remains `npx prisma migrate deploy`.
- Render Postgres `printgo-db-staging` is available (PostgreSQL 18), database `printgo_staging`.
- Read-only migration ledger contains 19 successful entries. Latest applied entry is `20261128000018_legacy_printer_qr_binding_restrict_delete_actions`. The two Legacy QR migrations already recorded in Staging are recognized; the candidate UP-02 migrations `20261120000016_add_up02_backfill_indexes`, `20261120000017_add_printjob_print_attempts`, and `20261121000018_add_printjob_reserved_for_retry` are not recorded and remain pending.
- Staging contains 10 Payments, 10 PrintJobs and 11 PrintHistory rows; PrintJobs are 9 COMPLETED and 1 FAILED. Both UP-02 supporting indexes are absent. This is a small staging snapshot, not a Production-scale proxy.
- This recheck was read-only. No service settings, database rows, schema, allowlists or deployments were changed.

## Verification

- GitHub Actions run #46696952736 (#360) for head `8f646723f53bf509b6dc5e6f55e7cdf4140c296b`: **passed**, with all three jobs successful on the current commit.
  - Printer Agent Fleet & Journal Tests: PASS
  - Frontend Tests (38) and Production Build: PASS
  - Backend Tests & PostgreSQL Integration: PASS, including migration-chain verification, UP-02 PostgreSQL transaction-wide concurrency, refund concurrency, QR integration, and queue failure/recovery suites
- Corrected PostgreSQL recovery fixtures align with the atomic WAITING -> PRINTING attempt reservation behavior.
- Cashfree gateway behavior was tested with mocks; no live gateway request is claimed here.
- CI and software tests do not certify physical printer hardware behavior.

### Phase 6 local migration verification

- The disposable PostgreSQL backfill fixture now includes the immutable checked-in UP-02 migrations 00017 and 00018 plus pre-backfill index migration 00016 directly with psql include commands; it no longer maintains a second copy of their SQL statements.
- The historical 00017 backfill remains unchanged to preserve migration immutability. Pre-backfill migration 00016 creates only the supporting indexes before the historical counter backfill; it does not change or replay migration 00017.
- Historical migration 00018 already adds reservedForRetry with NOT NULL DEFAULT false; no duplicate migration is needed.
- Reproducible PostgreSQL 16 synthetic benchmark using the exact checked-in SQL and 25,000 Payment / 100,000 PrintJob / 25,000 PrintHistory rows: with no supporting indexes, the Payment synchronization remained CPU-active and was cancelled after 90.137 s (no lock wait observed). With the exact pre-backfill migration 00016 applied before exact migrations 00017/00018, the Payment synchronization completed in 1.481 s; index builds took 0.146 s and 0.441 s. All backfill assertions passed and the transaction was rolled back. The no-index run did not complete, so no full unindexed migration time is claimed. See `docs/UP02_PREBACKFILL_INDEX_PERFORMANCE_REVIEW_2026-12-01.md` for methodology and limits.
- The synthetic run observed 40,000 of 40,000 FAILED jobs marked legacy-unknown, confirming the intentionally broad retry lockout. This is the current implementation policy: pre-existing FAILED jobs remain non-retryable even when PrintHistory is absent. A stakeholder explicitly approved the conservative FAILED-job lockout policy on 2026-12-01; see docs/UP02_FAILED_JOB_POLICY_DECISION_2026-12-01.md. This records the decision in the current work conversation but does not independently verify corporate role or delegated Product/Operations authority. Any separate role-specific sign-off required by release governance remains outstanding.
- Benchmark timings are not a Production estimate: the dataset was synthetic, local, and had no concurrent application write load. Render Staging has only 10 PrintJobs, 10 Payments and 11 PrintHistory rows; it is not representative of Production. Production row counts, data distribution, lock wait, WAL impact, and maintenance-window duration remain unverified.
- Historical local regression: refund/ambiguous-print/job-resolution backend suites 7/7 suites, 76/76 tests passed; frontend 5/5 files, 39/39 tests and Vite production build passed; Windows Agent 10/10 suites, 119/119 tests passed. Frontend npm install reported 13 vulnerabilities (1 moderate, 11 high, 1 critical); Agent install reported 16 vulnerabilities (10 moderate, 5 high, 1 critical). No audit fix was applied.
- Historical Client PC verification before the pre-backfill index reordering: the isolated PostgreSQL 16 disposable database had 22 migrations applied and `pr19_up02_postgresql_concurrency.test.js` passed 20/20. Those results predate the current migration order and are not the current migration-status proof.
- PR #20 restored-Staging-backup upgrade rehearsal (2026-12-01): the validated PostgreSQL 18.7 restore clone `printgo_staging_restore_verify` started with 19 successful migrations and exactly three pending UP-02 migrations. `npx prisma migrate deploy` on that local clone applied all three; final `prisma migrate status` reported the schema up to date and the ledger contained 22/22 successful entries. Core row counts remained 10 PrintJobs / 10 Payments / 11 PrintHistory. The 9 COMPLETED jobs were marked attempts=3/legacy-known; the single FAILED job was attempts=3/legacy-unknown; Payment attempt counters remained capped at 3. Both pre-backfill indexes were present, the two existing Legacy QR migration checksums matched the Staging ledger exactly, and all three Legacy QR FKs remained RESTRICT. The restored clone was stopped and preserved. This was local-clone execution only; no live Staging/Production migration was run. Full evidence: `docs/PR20_STAGING_BACKUP_UPGRADE_REHEARSAL_2026-12-01.md`.
- After preserving the Staging migration paths and moving the index migration before 00017, Prisma schema validation passed; the updated SQL fixture applied exact migrations 00016/00017/00018 and rolled back; targeted UP-02 index contract, Legacy QR and Phase 2 QR tests passed 9 suites, 61 tests, 0 failures. The historical 00017 Git blob was verified unchanged. `git diff --check`: PASS.
- An earlier clean final PostgreSQL archive (before the current migration-name/order correction) was restored into a separate verification database. All 31 public-table row counts matched, all 22 migration-ledger records matched, and public index/constraint counts matched (118 indexes / 336 constraints). The preserved backup SHA-256 is `8104623A708C07A52A7B4CB00200FEA26EF8A10E17642CC58ED3BA1B6DAD814A`.
- Windows-only local limitation: the 12-suite backend core group reported 11 suites / 302 tests passed and one failure in `advertisement_repair_and_safety.test.js` because Windows resolves `/var/data` against a local drive, causing the Linux persistent-storage assertion to see an existing path. This is environment-specific and remains pending confirmation from GitHub Actions on its Linux runner; it is not reported as a pass.
- Staging was queried read-only for migration history, schema, indexes and aggregate row counts. The single existing FAILED job (with PrintHistory) is affected by the current lockout predicate; no WAITING/PENDING_PAYMENT jobs were present. No Staging/Production database writes or migrations, live Cashfree gateway requests, physical printer actions, Agent deployment, or service deployment occurred.
## Operational risks and remaining release gates

- Physical compatibility certification on the client's Hyderabad Windows PC remains pending.
- Spooler queue clearance proves only that the spooler has cleared the job; it does not prove mechanical paper pickup/ejection or successful ink/toner transfer.
- The conservative FAILED-job lockout policy received stakeholder approval on 2026-12-01 (see the decision record). Confirm whether governance requires a separate designated Product/Operations sign-off. A representative isolated Production-scale database assessment remains pending; Staging is too small, and the hosted Production restore-test database blocks external access while its IP allowlist is empty. No allowlist was changed.
- Base-branch reconciliation is complete. The restored-Staging-backup Prisma upgrade rehearsal is PASS on PostgreSQL 18.7. Review the five-migration diff and complete a representative Production-scale target-database assessment before any merge/release decision.
- Staging/Production migration, service rollout, Agent installation/update, and customer printing require separate review and explicit authorization.
- No Staging or Production environment was modified during this work.

## Review boundary

- Draft for review only; PR remains a draft.
- Do not merge until current-head CI, formal review of all five migrations including pre-backfill index ordering, Staging migration-history parity review, representative Production-scale target-database performance review, Windows Agent deployment review, any required role-specific Product/Operations sign-off, and Hyderabad physical certification are explicitly completed and approved. The isolated restored-Staging-backup Prisma upgrade rehearsal is complete (PASS); live Staging migration remains a separately authorized release action.
- This PR does not authorize database migration, deployment, live Cashfree operations, customer printing, or Production changes.
