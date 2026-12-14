-- Preserve partial-print outcomes without guessing the number of pages physically printed.
ALTER TABLE "PrintHistory"
  ADD COLUMN "pagesPrinted" INTEGER,
  ADD COLUMN "pagesPrintedUnknown" BOOLEAN NOT NULL DEFAULT false;
