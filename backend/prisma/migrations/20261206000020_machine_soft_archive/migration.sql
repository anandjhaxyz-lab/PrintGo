-- Soft archive: preserve all Machine relations and historical records.
ALTER TABLE "Machine"
  ADD COLUMN "archivedAt" TIMESTAMP(3),
  ADD COLUMN "archivedBy" TEXT,
  ADD COLUMN "archiveReason" TEXT;

CREATE INDEX "Machine_archivedAt_idx" ON "Machine"("archivedAt");
