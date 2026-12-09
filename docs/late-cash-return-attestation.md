# Late Cash Return Attestation — Safety Specification

## Scope

Add a supplemental, immutable operator attestation for a historical cash-at-counter return whose original confirmation was recorded in a reconciliation note but whose dedicated ActivityLog event is missing.

This specification does not authorize production deployment or a production database write.

## Historical case under review

- Job short ID: e55f09cc
- PrintJob ID: 4e4f976d-25c4-4257-866a-e11ed62992cd
- Payment ID: 5ff88db0-40d2-4d42-8417-71763cc1f314
- ReconciliationRecord ID: 264d1ae0-f855-41d0-af87-e247156658ad
- Amount: INR 2
- Payment mode: CASH_AT_COUNTER
- Existing reconciliation note says customer received the physical cash return.
- The operator has separately affirmed in this conversation that the cash was returned and personally confirmed.
- No matching MANUAL_CASH_RETURN_CONFIRMED ActivityLog event was found.

## Required semantics

1. Record a new supplemental attestation at the actual server timestamp of submission. Never backdate it to the original transaction or reconciliation timestamp.
2. Use an explicit action such as CASH_RETURN_LATE_ATTESTATION_RECORDED, not MANUAL_CASH_RETURN_CONFIRMED, because this is a later attestation and not the original event.
3. Include the attesting authenticated user's immutable ID, role, server timestamp, job ID and short ID, payment ID, reconciliation record ID, amount, currency, payment method, and a clear statement that this is a retrospective attestation based on operator confirmation.
4. Preserve the original reconciliation record, PrintJob, Payment, and all existing audit rows. No update, delete, status transition, payment/refund action, dispatch, or print retry.
5. Do not infer that the operator's current identity is the same person as the historical confirmer. Store attesting user separately from any historical confirmer.
6. Require SUPERADMIN authorization and enforce the existing admin read-only guard. Do not bypass read-only mode.
7. Require explicit typed confirmation of the exact job short ID and a non-empty reason within a bounded length.
8. Verify server-side that the Job, Payment, and ReconciliationRecord IDs match each other; amount is exactly INR 2 for this case; payment is SUCCESS, cash, and PRINT_JOB; job is FAILED; dispatch state is NOT_DISPATCHED; and reconciliation record is already resolved with the existing note. Reject any mismatch.
9. Use a PostgreSQL transaction and transaction-scoped advisory lock keyed by the immutable PrintJob ID. Under the lock, check for an existing attestation for this job and action. Return an idempotent conflict/duplicate response without creating a second event.
10. Insert only one new ActivityLog row. Do not mutate ReconciliationRecord or any other model.
11. Do not include email addresses, secrets, credentials, or unnecessary personal data in the event details.

## Tests required before review

- SUPERADMIN accepted; non-SUPERADMIN rejected.
- Global read-only mode rejects the write.
- Exact job/payment/reconciliation mapping accepted.
- Wrong job, payment, amount, currency, payment mode, status, dispatch state, or unresolved record rejected.
- Missing/short/oversized reason rejected.
- Wrong typed job confirmation rejected.
- Existing attestation rejected/idempotent.
- Two concurrent submissions result in exactly one ActivityLog row.
- Transaction rollback leaves zero new rows on insert failure.
- Assert PrintJob, Payment, and ReconciliationRecord are byte-for-byte unchanged.
- Assert no Cashfree adapter, refund service, dispatch, or print retry is invoked.

## Release gates

- Implement only on branch `fix/late-cash-return-attestation`.
- Add migration only if a schema-level uniqueness guarantee is required and reviewed; do not modify historical data.
- Run focused tests, full backend tests, and PostgreSQL integration tests.
- Open a draft PR for review. Do not merge, deploy, or write to production without separate explicit authorization.
