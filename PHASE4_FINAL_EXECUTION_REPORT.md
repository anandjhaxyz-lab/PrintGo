# S3K Phase 4 — Final Execution Report

**Date:** 2026-12-08
**Workspace:** D:\S3K-Migration-Test
**Backend:** D:\S3K-Migration-Test\backend
**Test:** tests/phase4_customer_mobile_qr_flow.test.js

## Result

- **22 test cases passed**
- **0 test cases failed**
- **Process exit code:** 0
- **Test runner pre-flight:** PASSED
- **Database target:** printgo_disposable_target
- **Database host/port:** localhost:5433
- **BullMQ:** Not configured; development/test in-memory fallback used

## Test coverage verified

1. Active QR creates a fresh customer session.
2. Revoked QR is rejected with HTTP 410.
3. Replaced QR is rejected with HTTP 410.
4. Expired session is rejected with HTTP 410.
5. Customer cannot select another printer; server-side binding is enforced.
6. Valid PDF upload and PDF magic bytes.
7. Corrupted/spoofed upload rejected with HTTP 400.
8. Server-calculated authoritative price snapshot.
9. Forged/unauthorized payment completion rejected.
10. Duplicate payment confirmation is idempotent.
11. Job routes to the mapped printer room.
12. Suspended printer mapping fails closed with HTTP 403.
13. Cross-session job status query rejected with HTTP 403.
14. Disconnected agent path handled safely.
15. Concurrent QR resolutions create isolated sessions.
16. Public pre-scan endpoint exposes no secrets/internal DB IDs.
17. Tampered/invalid JWT rejected.
18. Full customer mobile flow end-to-end.
19. Device QR binds the exact PrinterDevice through Session and PrintJob.
20. Rotating device QR preserves PrinterDevice mapping.
21. Historical placeholder-bound Machine QR remains Machine-scoped.
22. Device QR activation/scanning fail closed when dispatch feature flag is off.

## Isolated PostgreSQL provisioning

- PostgreSQL version: 16.16
- New data directory: D:\PostgreSQL\16\s3k_phase4_disposable
- Listener: localhost:5433 only
- Database: printgo_disposable_target
- Public schema tables after migration: 31
- Prisma migrations found/applied: 20
- Prisma migration status: Database schema is up to date.
- Local credential file: D:\S3K-Migration-Test\.pg_credentials.local
- Credential file confirmed Git-ignored.
- **No password or connection secret is recorded in this report.**

## Post-test cleanup audit

Read-only counts after the test run:

| Table | Remaining rows |
|---|---:|
| Company | 0 |
| Machine | 0 |
| PrinterQr | 0 |
| PrinterDevice | 0 |
| Session | 0 |
| Document | 0 |
| PrintJob | 0 |
| Payment | 0 |
| Transaction | 0 |

All nine audited fixture tables contained zero rows after the run.

## Safety boundaries observed

- Existing PostgreSQL cluster at D:\PostgreSQL\16\data on port 5432 remained running and untouched.
- Separate disposable cluster uses its own data directory on port 5433.
- No production or staging database was accessed or changed.
- No Render deployment or configuration was changed.
- No Cashfree gateway call or credential access occurred.
- No physical printer job was sent.
- Phase 4 tests were run only against localhost:5433/printgo_disposable_target.
- Test suite's internal database safety guard remained enabled.

## Final status

**PHASE 4: COMPLETE — 22/22 PASS, 0 FAIL.**

This report records the Phase 4 automated test result only. It does not constitute production launch approval or a physical printer/payment gateway acceptance test.
