const fs = require('fs');
const path = require('path');

const migrations = path.join(__dirname, '../prisma/migrations');
const originalAttempt = fs.readFileSync(path.join(migrations, '20261120000017_add_printjob_print_attempts/migration.sql'), 'utf8');
const originalReservation = fs.readFileSync(path.join(migrations, '20261121000018_add_printjob_reserved_for_retry/migration.sql'), 'utf8');
const indexMigration = fs.readFileSync(path.join(migrations, '20261120000016_add_up02_backfill_indexes/migration.sql'), 'utf8');
const schema = fs.readFileSync(path.join(__dirname, '../prisma/schema.prisma'), 'utf8');
const fixture = fs.readFileSync(path.join(__dirname, 'sql/up02_migration_history_backfill.test.sql'), 'utf8');

describe('UP-02 immutable migration history and additive indexes', () => {
  it('preserves the historical 00017 attempt-counter migration contract', () => {
    expect(originalAttempt).toContain('ADD COLUMN IF NOT EXISTS "authorizedPrintAttempts"');
    expect(originalAttempt).toContain('ADD COLUMN IF NOT EXISTS "printAttempts"');
    expect(originalAttempt).toContain('UPDATE "PrintJob"');
  });

  it('preserves the historical 00018 retry reservation column', () => {
    expect(originalReservation).toContain('ADD COLUMN IF NOT EXISTS "reservedForRetry" BOOLEAN NOT NULL DEFAULT false');
  });

  it('adds only the two supporting indexes in pre-backfill migration 00016', () => {
    expect(indexMigration).toContain('CREATE INDEX IF NOT EXISTS "PrintHistory_printJobId_idx"');
    expect(indexMigration).toContain('CREATE INDEX IF NOT EXISTS "PrintJob_paymentId_idx"');
    expect(indexMigration).not.toMatch(/ALTER TABLE|UPDATE\s+/i);
  });

  it('keeps Prisma schema indexes aligned with pre-backfill migration 00016', () => {
    const printJob = schema.match(/model PrintJob \{[\s\S]*?\n\}/)?.[0] || '';
    const printHistory = schema.match(/model PrintHistory \{[\s\S]*?\n\}/)?.[0] || '';
    expect(printJob).toContain('@@index([paymentId])');
    expect(printHistory).toContain('@@index([printJobId])');
  });

  it('tests the exact checked-in migration SQL in the disposable PostgreSQL fixture', () => {
    expect(fixture).toContain('\\ir ../../prisma/migrations/20261120000017_add_printjob_print_attempts/migration.sql');
    expect(fixture).toContain('\\ir ../../prisma/migrations/20261121000018_add_printjob_reserved_for_retry/migration.sql');
    expect(fixture).toContain('\\ir ../../prisma/migrations/20261120000016_add_up02_backfill_indexes/migration.sql');
  });
});
