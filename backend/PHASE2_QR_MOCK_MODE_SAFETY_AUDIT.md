# Phase 2 QR Jest Mock-Mode Safety Audit

**Date:** 2026-12-08
**Target:** backend/tests/phase2_printer_qr_services_and_api.test.js
**Verdict:** NOT SAFE TO EXECUTE IN CURRENT WORKSPACE STATE

## Decisive runtime condition

A non-secret presence check returned:
- DATABASE_URL set: false
- .pg_credentials.local exists: true
- GITHUB_ACTIONS set: false

The test file's bootstrap logic at lines 51-61 selects the real Prisma path whenever .pg_credentials.local exists and DATABASE_URL is absent:
- Line 55: checks fs.existsSync(credsPath)
- Line 56: reads the credential file
- Line 57: extracts POSTGRES_PASSWORD
- Line 58: builds a PostgreSQL URL for localhost:5433/printgo_disposable_target
- Lines 59-61: validates the URL and constructs a real PrismaClient

Therefore, running the requested Jest command now would not use In-Memory Mock Mode. It would read the credential file and connect to the disposable PostgreSQL cluster. The safe-next-steps instructions explicitly prohibit that connection and prohibit reading secrets. Execution was stopped before running Jest.

## Mock-mode code review (static inspection)

- Lines 12-15 declare in-memory Maps for companies, machines, printer QRs and sessions.
- Lines 77-479 define a mockPrisma object whose delegates use those Maps and return in-memory results.
- Lines 482-495 assign the mock to prisma and intercept the shared Prisma module for Jest.
- In Mock Mode, setupDatabase() (lines 501 onward) calls the mock raw-query method and then fixture delegates.
- cleanupDatabase() (lines 600 onward) calls session, QR, machine and company deleteMany methods, then $disconnect.
- The mock implementations for those deleteMany methods mutate only the corresponding in-memory Maps.
- The file also has a Standalone Node runner (after the Jest definitions); this was not invoked.

## Additional observations

- Top-level lines 18-19 set default JWT_SECRET and PUBLIC_APP_URL values if absent. This is process-local environment mutation.
- Test A3 temporarily changes NODE_ENV and URL-related environment values, then restores NODE_ENV and PUBLIC_APP_URL in finally. It deletes PUBLIC_FRONTEND_URL and FRONTEND_URL but does not snapshot/restore those two variables.
- No external network calls, file writes, subprocesses or live service connections were identified in the test file's directly inspected setup, fixture and cleanup code. This is not a full dependency-graph proof for all imported modules.
- setupDatabase() uses the mock's synthetic current_database()/port response when Mock Mode is active; that response is a simulated safety identity, not evidence of a live database.
- The present credential-file condition overrides the theoretical mock path. No test was run.

## Git and change boundary

- Git status was checked before/after the audit and remained unchanged during this audit.
- No application source, test, migration, package or configuration file was edited.
- No environment variables were set by the audit process.
- No secret contents were read or displayed.
- No PostgreSQL, Render, staging, production, payment gateway, external API, webhook or printer was contacted.

## Decision

**DO NOT RUN** `npx jest tests/phase2_printer_qr_services_and_api.test.js --runInBand --no-cache` in the current workspace state.

A separate explicit authorization and a redesigned test isolation mechanism would be required before execution. Do not delete, rename, hide or modify the credential file to force Mock Mode.
