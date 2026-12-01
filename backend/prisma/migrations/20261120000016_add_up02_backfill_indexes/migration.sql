-- UP-02 supporting indexes are built before the historical attempt/backfill migrations.
-- The original 00017 migration remains the source of counter backfill.
CREATE INDEX IF NOT EXISTS "PrintHistory_printJobId_idx" ON "PrintHistory"("printJobId");
CREATE INDEX IF NOT EXISTS "PrintJob_paymentId_idx" ON "PrintJob"("paymentId");
