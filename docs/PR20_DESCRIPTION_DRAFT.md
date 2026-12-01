## Relationship to PR #19 and change scope

This is the safety follow-up for [PR #19](https://github.com/anandjhaxyz-lab/PrintGo/pull/19), targeting branch fix/multi-printer-release-blockers.

**Last verified remote PR snapshot before this migration-history correction (2026-12-01):** 20 commits, 53 changed files, 10,620 additions, and 194 deletions. Remote PR head: `cfa5a832a56bc734184e2ff5dace4934ef4e7bfd`. GitHub Actions run #354 passed all three jobs on that head; this result does not validate the migration-history changes currently being prepared.

The PR base-branch update was reconciled in merge commit `cfa5a832a56bc734184e2ff5dace4934ef4e7bfd`. The latest verified comparison was 0 commits behind and 20 commits ahead.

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

1. `20261120000017_add_printjob_print_attempts`
2. `20261121000018_add_printjob_reserved_for_retry`
3. `20261127000017_legacy_printer_qr_bindings`
4. `20261128000018_legacy_printer_qr_binding_restrict_delete_actions`
5. `20261201000021_add_up02_backfill_indexes`

The Legacy QR migration names above (items 3 and 4) are already present in Render Staging history from earlier work. This PR preserves the exact original SQL bytes and checksums so Prisma can recognize and skip those already-applied migrations. Their numeric suffixes repeat 00017/00018 used by the earlier UP-02 migrations; the full timestamped names are unique and define the migration order. UP-02 migrations 1 and 2 and index migration 5 have not been applied to Staging or Production. See docs/AMBIGUOUS_PRINT_AND_REFUND_SAFETY_SPECIFICATION.md for the backfill behavior and rollout safeguards.

**No Staging or Production migration was executed by this PR.** Any pending migration requires a separate review, backup verification, and explicit authorization.

## Verification

- GitHub Actions run #46680251874 (#354) for head `cfa5a832a56bc734184e2ff5dace4934ef4e7bfd`: **passed**, with all three jobs successful. This result predates the migration-history correction described in this document and does not validate that correction; a fresh CI run is required after commit/push.
  - Backend Tests & PostgreSQL Integration: PASS
  - UP-02 PostgreSQL concurrency/recovery: PASS
  - Concurrent Refund Retry Integration: PASS
  - Printer Agent Fleet & Journal: PASS
  - Frontend Tests (38) and Production Build: PASS
- Corrected PostgreSQL recovery fixtures align with the atomic WAITING -> PRINTING attempt reservation behavior.
- Cashfree gateway behavior was tested with mocks; no live gateway request is claimed here.
- CI and software tests do not certify physical printer hardware behavior.

### Phase 6 local migration verification

- The disposable PostgreSQL backfill fixture now includes the immutable checked-in UP-02 migrations 00017 and 00018 plus additive index migration 00021 directly with psql include commands; it no longer maintains a second copy of their SQL statements.
- The historical 00017 backfill remains unchanged to preserve migration immutability. Migration 00021 adds only the supporting indexes; it does not replay or alter historical counter backfill.
- Historical migration 00018 already adds reservedForRetry with NOT NULL DEFAULT false; no duplicate migration is needed.
- Local PostgreSQL 16 synthetic benchmark: 25,000 Payment rows, 100,000 PrintJob rows, and 25,000 PrintHistory rows. The PrintJob backfill took approximately 2.56 s; targeted Payment synchronization approximately 0.34 s; supporting index creation approximately 0.04 s and 0.11 s.
- The synthetic run observed 40,000 of 40,000 FAILED jobs marked legacy-unknown, confirming the intentionally broad retry lockout. This is the current implementation policy: pre-existing FAILED jobs remain non-retryable even when PrintHistory is absent. This documentation does not record explicit Product/Operations acceptance or deployment approval; any such sign-off remains a separate release gate.
- Benchmark timings are not a Production estimate: the dataset was synthetic, local, and had no concurrent application write load. Production row counts, data distribution, lock wait, WAL impact, and maintenance-window duration remain unverified.
- Historical local regression: refund/ambiguous-print/job-resolution backend suites 7/7 suites, 76/76 tests passed; frontend 5/5 files, 39/39 tests and Vite production build passed; Windows Agent 10/10 suites, 119/119 tests passed. Frontend npm install reported 13 vulnerabilities (1 moderate, 11 high, 1 critical); Agent install reported 16 vulnerabilities (10 moderate, 5 high, 1 critical). No audit fix was applied.
- Latest Client PC verification (DESKTOP-QB6Q3BC, 2026-12-01): isolated PostgreSQL 16 at 127.0.0.1:5433 reports 22 migrations found, 22 successful, schema up to date. `pr19_up02_postgresql_concurrency.test.js` passed 20/20 on that database. The historical UP-02 backfill fixture using the checked-in 00017, 00018 and 00021 migrations passed and rolled back its synthetic schema. Legacy QR alias and UP-02 contract tests passed 8 suites / 41 tests; Phase 3 Admin QR integration passed 10/10; Phase 4 Customer Mobile QR flow passed 22/22.
- PR #20 migration-history parity preflight (2026-12-01): a separate local PostgreSQL 18.7 clone restored from the validated 2026-12-01 Staging archive retained all 19 Staging migration-ledger entries and exact checksums for both Legacy QR migrations. Prisma 5.22.0 found 22 migration directories and exactly three pending migrations: UP-02 attempt counters, UP-02 retry reservation, and UP-02 supporting indexes. This confirms the renamed Legacy QR migrations are recognized as already applied. The isolated migrate deploy execution rehearsal was not completed; no Staging or Production migration was run.
- After preserving the Staging migration paths, Prisma schema validation passed and Legacy QR / Phase 2 QR regression tests passed 8 suites, 56 tests, 0 failures. `git diff --check`: PASS.
- A clean final PostgreSQL archive was restored into a separate verification database. All 31 public-table row counts matched, all 22 migration-ledger records matched, and public index/constraint counts matched (118 indexes / 336 constraints). The final backup SHA-256 is `8104623A708C07A52A7B4CB00200FEA26EF8A10E17642CC58ED3BA1B6DAD814A`.
- Windows-only local limitation: the 12-suite backend core group reported 11 suites / 302 tests passed and one failure in `advertisement_repair_and_safety.test.js` because Windows resolves `/var/data` against a local drive, causing the Linux persistent-storage assertion to see an existing path. This is environment-specific and remains pending confirmation from GitHub Actions on its Linux runner; it is not reported as a pass.
- Staging was queried read-only for migration history, schema and aggregate row counts. No Staging/Production database writes or migrations, live Cashfree gateway requests, physical printer actions, Agent deployment, or service deployment occurred.
## Operational risks and remaining release gates

- Physical compatibility certification on the client's Hyderabad Windows PC remains pending.
- Spooler queue clearance proves only that the spooler has cleared the job; it does not prove mechanical paper pickup/ejection or successful ink/toner transfer.
- Review the conservative FAILED-job lockout policy with Product/Operations. Separately validate historical migration 00017 performance and operational impact against a representative isolated copy of the target database before rollout.
- Base-branch reconciliation is complete. Review the final migration-history diff and confirm the isolated Prisma deploy rehearsal before merge.
- Staging/Production migration, service rollout, Agent installation/update, and customer printing require separate review and explicit authorization.
- No Staging or Production environment was modified during this work.

## Review boundary

- Draft for review only; PR remains a draft.
- Do not merge until code review, CI, all five migration reviews, Staging migration-history parity review, Windows Agent deployment review, Product/Operations review of the legacy FAILED-job lockout policy, and Hyderabad physical certification are explicitly completed and approved.
- This PR does not authorize database migration, deployment, live Cashfree operations, customer printing, or Production changes.
