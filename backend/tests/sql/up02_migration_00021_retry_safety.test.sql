\set ON_ERROR_STOP on

BEGIN;

DO $$
BEGIN
  IF current_database() <> 'printgo_disposable_target' THEN
    RAISE EXCEPTION 'SAFETY CHECK FAILED: Refusing to execute migration test against database "%". Script can only run against "printgo_disposable_target".', current_database();
  END IF;
END $$;

DROP SCHEMA IF EXISTS migration_00021_up02_test CASCADE;
CREATE SCHEMA migration_00021_up02_test;
SET LOCAL search_path TO migration_00021_up02_test, public;

CREATE TABLE "Payment" (
  "id" TEXT PRIMARY KEY,
  "status" TEXT NOT NULL
);

CREATE TABLE "PrintJob" (
  "id" TEXT PRIMARY KEY,
  "shortId" TEXT NOT NULL,
  "status" TEXT NOT NULL,
  "paymentId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE "PrintHistory" (
  "id" TEXT PRIMARY KEY,
  "printJobId" TEXT NOT NULL
);

INSERT INTO "Payment" ("id", "status") VALUES
  ('pay_comp', 'SUCCESS'),
  ('pay_canc', 'SUCCESS'),
  ('pay_wait_clean', 'SUCCESS'),
  ('pay_wait_hist', 'SUCCESS');

INSERT INTO "PrintJob" ("id", "shortId", "status", "paymentId") VALUES
  ('job_comp', 'jcomp1', 'COMPLETED', 'pay_comp'),
  ('job_canc', 'jcanc1', 'CANCELLED', 'pay_canc'),
  ('job_part', 'jpart1', 'CANCELLED_AFTER_PARTIAL_PRINT', 'pay_canc'),
  ('job_wait_clean', 'jwclean1', 'WAITING', 'pay_wait_clean'),
  ('job_wait_hist', 'jwhist1', 'WAITING', 'pay_wait_hist');

INSERT INTO "PrintHistory" ("id", "printJobId") VALUES
  ('hist_1', 'job_wait_hist');

\ir ../../prisma/migrations/20261220000021_up02_retry_safety_and_attempts/migration.sql

DO $assert$
BEGIN
  IF (SELECT "printAttempts" FROM "PrintJob" WHERE "id" = 'job_comp') <> 3 THEN
    RAISE EXCEPTION 'MIGRATION 00021 FAILURE: COMPLETED job must backfill printAttempts = 3';
  END IF;
  IF (SELECT "legacyAttemptsUnknown" FROM "PrintJob" WHERE "id" = 'job_canc') IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'MIGRATION 00021 FAILURE: CANCELLED job must fail closed';
  END IF;
  IF (SELECT "legacyAttemptsUnknown" FROM "PrintJob" WHERE "id" = 'job_part') IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'MIGRATION 00021 FAILURE: CANCELLED_AFTER_PARTIAL_PRINT job must fail closed';
  END IF;
  IF (SELECT "printAttempts" FROM "PrintJob" WHERE "id" = 'job_wait_clean') <> 0 OR
     (SELECT "legacyAttemptsUnknown" FROM "PrintJob" WHERE "id" = 'job_wait_clean') IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'MIGRATION 00021 FAILURE: untouched WAITING job without history must retain 0 attempts';
  END IF;
  IF (SELECT "legacyAttemptsUnknown" FROM "PrintJob" WHERE "id" = 'job_wait_hist') IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'MIGRATION 00021 FAILURE: WAITING job with PrintHistory must fail closed';
  END IF;
  IF EXISTS (SELECT 1 FROM "PrintJob" WHERE "reservedForRetry" IS DISTINCT FROM false) THEN
    RAISE EXCEPTION 'MIGRATION 00021 FAILURE: all rows must have reservedForRetry = false';
  END IF;
  IF (SELECT "authorizedPrintAttempts" FROM "Payment" WHERE "id" = 'pay_canc') <> 3 THEN
    RAISE EXCEPTION 'MIGRATION 00021 FAILURE: pay_canc must cap authorizedPrintAttempts at 3';
  END IF;
  RAISE NOTICE 'PASS: Migration 00021 UP-02 conservative backfill verified.';
END
$assert$;

ROLLBACK;
