# PrintGo — Ambiguous Print & Refund Protection Safety Specification

## 1. Overview & Purpose

This document specifies the safety controls and reconciliation architecture implemented in `PrintGo-PR19-SafetyFollowup` (branch `fix/pr19-ambiguous-refund-safety`).

In physical kiosk operations, blind trust in downstream network responses or transient operating system spooler signals risks severe business anomalies:
1. **Double Loss Risk**: Paper ejects or partially prints, but backend erroneously fails the job and triggers an automated refund.
2. **Double Refund Risk**: Network timeouts or provider 5xx/409 errors trigger blind retries that regenerate provider identities, leading to duplicate disbursements from Cashfree balances.

This specification establishes strict fail-closed boundaries across agent spooler monitoring, backend socket ingestion, stuck-job recovery, and Cashfree payment reconciliation.

---

## 2. Print Completion & Ambiguity Semantics

### 2.1 Spooler Clearance vs. Sensor Physical Ejection
Standard USB and virtual GDI/PCL printers in kiosk deployments do not possess reliable hardware completion sensors. When a job disappears from the Windows Print Spooler (`Get-PrintJob`), this indicates only that:
- Spooler memory buffer has transferred bytes to the printer firmware/controller buffer.
- It does **not** prove physical paper emergence or completion.

Consequently:
- Protocol event `print_physical_success` is superseded by `print_spooler_cleared`.
- Backend socket handler requires positive observation evidence (`wasSeenInQueue === true`) and strict multi-tenant ownership validation (`job.printerDeviceId === report.printerDeviceId`).
- Audit history records the factual truth: `"Print job cleared from Windows spooler queue (spooler clearance verified; hardware lacks paper-out exit sensor)"`.

### 2.2 Post-Dispatch Ambiguity Protection
If an error occurs after handoff (`DISPATCH_INTENT` or `PRINTING`):
- Errors such as `PaperJam`, `PaperOut`, `Error`, or spooler polling timeouts indicate that paper may have partially fed or printed.
- The printer agent emits `print_physical_ambiguous` (never `print_physical_error`).
- The backend socket handler locks the job in `PRINTING` status (`isAmbiguous: true`), preventing automatic transition to `FAILED` and suppressing automated refund dispatch.
- Resolution requires authorized human/administrative intervention via `resolveAmbiguousJob`.

---

## 3. Stuck PRINTING Job Recovery (`reconcileStuckPrintingJobs`)

Legacy watchdog routines erroneously transitioned jobs remaining in `PRINTING` over 15 minutes to `FAILED` and issued refunds. This violated the fail-closed principle.

Under the new recovery contract (`queueService.reconcileStuckPrintingJobs`):
1. **Preserve State**: The job remains in `PRINTING` status. No automatic transition to `FAILED` or refund occurs.
2. **Persistent Incident Logging**: A `ReconciliationRecord` is created in PostgreSQL with:
   - `discrepancyType: 'STUCK_PRINTING_JOB'`
   - `status: 'FLAGGED_FOR_AUDIT'`
   - Contextual metadata (job ID, machine ID, queue name, duration stuck).
3. **Admin Escalation**: High-priority alert is dispatched to admins/operators.
4. **Agent Query**: A `reconcile_active_jobs` event is broadcast to the connected printer agent socket to inspect local journal and spooler status.

---

## 4. Cashfree Refund Idempotency & Uncertain Outcome Handling

### 4.1 Error Classification Hierarchy
All Cashfree refund responses and network exceptions are classified deterministically in `cashfreeGateway.adapter.js`:
- `isDuplicate`: HTTP 409 or response code `refund_already_exists`.
- `isTimeout`: `ECONNABORTED`, `ETIMEDOUT`, or client request timeout.
- `isConnectionReset`: `ECONNRESET`, `ECONNREFUSED`, `EPIPE`, socket hang up.
- `isServerError`: HTTP 500, 502, 503, 504.
- `isUncertainOutcome`: Any timeout, connection reset, or 5xx server error occurring after the request payload was transmitted over the wire.
- `isDefinitiveFailure`: HTTP 400 with invalid order/payment credentials or explicit business rejection before execution.

### 4.2 Idempotency & Identity Immutability
- **Provider Refund ID Preservation**: Once a refund record is claimed or created, its `gatewayRefundId` is immutable. Retries never generate a second provider identity (`uniqueRefundId`).
- **Uncertain Outcomes**: On `isUncertainOutcome`, status remains `PROCESSING` and `retryEligible` is set to `false`. Blind external retries are rejected with HTTP 409 / 502.
- **Duplicate Handling**: On `isDuplicate` (HTTP 409), the service executes immediate external reconciliation against Cashfree (`getRefundDetails`) using the existing `gatewayRefundId` without creating new external refund requests.
- **Transactional Row Locking**: Advisory locks (`pg_advisory_xact_lock`) and Prisma transactions with extended timeouts (`maxWait: 10000`, `timeout: 15000`) guarantee serial execution and eliminate race conditions.

---

## 5. Verification & Test Coverage

The implementation is verified by comprehensive unit and database integration test suites:
1. `tests/spooler.test.js`: Spooler clearance and ambiguous error emission tests.
2. `tests/pr19_safety_followup_ambiguous_printing.test.js`: Stuck-job fail-closed retention, admin alerting, and spooler clearance evidence validation.
3. `tests/pr19_cashfree_uncertain_outcome.test.js`: 8 unit test scenarios covering duplicate handling, timeouts, 5xx server errors, identity immutability, and cumulative balance protection.
4. `tests/refund_idempotency_retry.test.js`: Unit tests for retry idempotency and gateway error mapping.
5. `tests/job_resolution_concurrency.integration.test.js`: Multi-process PostgreSQL integration testing conflicting vs matching admin resolutions.
6. `tests/refund_concurrent_retry.integration.test.js`: Multi-process PostgreSQL integration testing concurrent refund attempts and reconciliation recovery.

## 6. Legacy QR alias and UP-02 migrations

### 6.0 Historical Staging migrations - audited legacy QR to physical-printer binding

Migration `20261127000017_legacy_printer_qr_bindings` creates LegacyPrinterQrBinding. Each record links one existing machine-level PrinterQr to one exact PrinterDevice and stores the approval/revocation status, operator reason, approver identity, timestamps, and revocation reason. A unique constraint on printerQrId preserves one permanent binding record per legacy QR, including a revoked tombstone.

The binding is not created automatically and does not rewrite existing PrinterQr or Session rows. Only SUPERADMIN may approve or revoke a binding, with a non-whitespace reason of at least 10 characters. Approval is limited to an unbound machine-level QR or its exact same-machine Phase 1 DISCOVERY_REQUIRED default placeholder, and to a target PrinterDevice that is on the same Machine, ACTIVE, approved, and bound to an exact Windows queue. It cannot override an already mapped real child-device QR. Revocation is terminal; the row remains as an audit tombstone and the same QR cannot be rebound. A replacement/new QR is required.

Customer metadata and session resolution use only an explicitly ACTIVE, validated binding. The resolved session and signed mobile token are bound to the target printerDeviceId; availability is read from that exact device. Missing, stale, invalid, revoked, or ambiguous binding/telemetry fails closed and must not fall back to a different printer.

Migration `20261128000018_legacy_printer_qr_binding_restrict_delete_actions` replaces the three foreign-key delete actions with RESTRICT. The Prisma model must remain aligned with this final state. These restrictions preserve the approval/revocation tombstone and prevent silent remapping through deletion of the QR, Machine, or PrinterDevice.

Legacy alias activation remains gated by ENABLE_MULTI_PRINTER_DISPATCH. No existing QR mapping is automatically approved or changed by these migrations. The two migration identities and SQL files above are already present in Render Staging history; this candidate preserves their exact names and bytes so Prisma can recognize them as applied instead of attempting to recreate the table. Some numeric suffixes repeat across different dates (`00016`, `00017`, `00018`); the complete timestamped migration names are unique and define the migration order.

## 6.1 UP-02 Attempt Accounting Migrations

### 6.1 Historical migration 00017 - transaction-wide attempt counters

The immutable historical migration 20261120000017_add_printjob_print_attempts adds Payment.authorizedPrintAttempts, Payment.legacyAttemptsUnknown, PrintJob.printAttempts, and PrintJob.legacyAttemptsUnknown.

The backfill is deliberately fail-closed:

| Existing PrintJob status | Backfill behavior |
|---|---|
| COMPLETED / REFUNDED | Set printAttempts = 3; legacy-unknown remains false |
| PRINTING | Set printAttempts = 3 and legacyAttemptsUnknown = true |
| FAILED | Set both values to 3 / true when PrintHistory exists OR createdAt < NOW() |
| WAITING / PENDING_PAYMENT with PrintHistory | Set both values to 3 / true |
| WAITING / PENDING_PAYMENT without PrintHistory | Retain zero attempts and false legacy-unknown |

**Important operational impact:** for rows already present when the migration runs, createdAt < NOW() will ordinarily be true. Therefore, practically all pre-existing FAILED jobs will be marked exhausted and legacy-unknown, even when no PrintHistory row exists. This intentionally avoids granting an old failed job a fresh attempt when its physical dispatch history cannot be proven. Operators should expect such jobs to remain blocked by the legacy safety gate rather than assume they are retryable.

The Payment counter is backfilled from the sum of its PrintJobs' printAttempts, capped at three. The Payment legacy-unknown flag is set if any related PrintJob has unknown legacy history. The historical migration is preserved unchanged. A pre-backfill migration, `20261120000016_add_up02_backfill_indexes`, creates indexes on PrintHistory.printJobId and PrintJob.paymentId before migration 00017 runs. This ordering is intentional: without the PrintJob.paymentId index, Payment counter synchronization can repeatedly scan PrintJob. Migration 00017 itself remains unchanged. The Prisma schema declares the same indexes so the migration and model remain aligned.

### 6.1.1 Legacy FAILED-job policy and approval boundary

The implementation uses the conservative behavior described above: all pre-existing FAILED PrintJobs matching the migration predicate remain exhausted (printAttempts = 3) and fail-closed (legacyAttemptsUnknown = true), including rows without a PrintHistory record. The implementation must not introduce an automatic retry exception or reset these counters/flags.

The requesting stakeholder explicitly approved this conservative FAILED-job lockout policy on 2026-12-01; the decision is recorded in docs/UP02_FAILED_JOB_POLICY_DECISION_2026-12-01.md. This records approval from the current work conversation but does not independently verify corporate role or delegated Product/Operations authority; any separate role-specific sign-off required by release governance remains outstanding. This policy approval is not deployment approval. Production rollout still requires the representative-database performance review, backup/restore verification, migration review, and separate explicit authorization described below.
### 6.2 Historical migration 00018 - retry reservation ownership

The immutable historical migration 20261121000018_add_printjob_reserved_for_retry adds PrintJob.reservedForRetry BOOLEAN NOT NULL DEFAULT false.

The flag identifies a specific PrintJob that has been moved from FAILED to WAITING by an authorized operator retry. This per-job marker lets the stranded-job reconciler distinguish that retry from an ordinary waiting job or a sibling PrintJob sharing the same Payment. Existing rows are backfilled to false.

When the authorized retry is dispatched, the queue transaction reserves the Payment attempt and claims WAITING -> PRINTING in the same database transaction; it increments PrintJob.printAttempts and clears reservedForRetry as part of that claim. If the claim fails, the transaction rolls back the Payment reservation as well. The generic PUT /api/jobs/:id/status service rejects FAILED -> WAITING transitions; retries must use POST /api/admin/dispatch-job, which owns the payment/refund advisory lock, retry marker, attempt reservation, and mandatory audit records.

### 6.3 Required rollout order and safety boundary

1. Review all five migration files and the backfill impact against a representative, isolated copy of the target database. Confirm the pre-backfill indexes are created before migration 00017.
2. Confirm the deployed application code includes the LegacyPrinterQrBinding model, SUPERADMIN approval/revocation routes, QR/session resolution and per-device telemetry path, plus all UP-02 attempt fields and reservedForRetry.
3. Take and verify a restorable database backup immediately before any approved migration.
4. Apply migrations in full timestamp order: `20261120000016_add_up02_backfill_indexes`; `20261120000017_add_printjob_print_attempts`; `20261121000018_add_printjob_reserved_for_retry`; `20261127000017_legacy_printer_qr_bindings`; and `20261128000018_legacy_printer_qr_binding_restrict_delete_actions`. On databases where the two Legacy QR migrations are already recorded as applied, verify their exact checksums and let Prisma skip them; do not replay or rename those applied migrations. Verify the resulting UP-02 schema and representative row counts/backfill values.
5. Deploy the matching backend and Agent release only under a separately approved rollout plan.
6. Keep unresolved legacy jobs fail-closed; do not manually reset counters or uncertainty flags to bypass the migration's safety policy. Verify the reconciler's payment-level >= 3 guard and ensure refused direct dispatch results are recorded as skipped rather than dispatched.

These migrations have **not** been applied to Staging or Production by this PR. Documentation and CI verification do not constitute deployment approval. Any environment migration or rollout requires separate explicit authorization.
