# UP-02 FAILED-job Lockout Policy Decision

**Decision date:** 2026-12-01 (Asia/Kolkata)
**Decision source:** Explicit approval from the requesting stakeholder in the current work conversation
**Scope:** Conservative FAILED-job legacy backfill behavior only

## Decision

Proceed with the existing fail-closed policy without adding exceptions:

- A pre-existing FAILED PrintJob that matches the migration predicate (PrintHistory exists OR createdAt < NOW()) is backfilled with printAttempts = 3 and legacyAttemptsUnknown = true.
- Such jobs remain blocked from automatic retry because physical dispatch history cannot be proven.
- Do not reset the counters or legacy-uncertainty flags automatically.
- Any permitted operator retry remains subject to the separately audited operator workflow and its existing attempt limits.

## Approval record

The requesting stakeholder explicitly approved the policy in the current conversation after the lockout policy and its release-gate implications were described. This is recorded as approval to proceed with the stated policy, not as approval of a modified policy.

This record does not independently verify the requester's corporate title, delegated Product/Operations authority, or any internal approval workflow. If release governance requires a separate role-specific Product/Operations sign-off, that evidence must still be attached or recorded before merge.

## Explicit boundary

This approval is limited to the FAILED-job lockout policy. It does **not** authorize:

- Any Staging or Production database write or migration
- Prisma migrate deploy, backup overwrite, allowlist/network change, or data correction
- Service or Windows Agent deployment
- Live Cashfree operations or customer printing
- Marking PR #20 ready, requesting reviewers, or merging the PR

Those actions remain subject to their separate verification and authorization gates.