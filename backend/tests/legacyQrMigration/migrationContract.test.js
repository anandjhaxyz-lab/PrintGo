const fs = require('fs');
const path = require('path');
const migration = fs.readFileSync(path.join(__dirname, '../../prisma/migrations/20261127000019_legacy_printer_qr_bindings/migration.sql'), 'utf8');
describe('legacy QR migration SQL contract (static isolated)', () => {
  test('creates binding table with required identity and audit fields', () => {
    for (const field of ['printerQrId','machineId','printerDeviceId','status','reason','approvedAt','approvedBy','revokedAt','revokedBy','revokedReason']) {
      expect(migration).toContain('"' + field + '"');
    }
    expect(migration).toContain('CREATE TABLE "LegacyPrinterQrBinding"');
  });
  test('enforces one binding record per legacy QR', () => {
    expect(migration).toContain('CREATE UNIQUE INDEX "LegacyPrinterQrBinding_printerQrId_key"');
  });
  test('enforces QR, machine and target-device referential integrity', () => {
    expect(migration).toContain('REFERENCES "PrinterQr"("id")');
    expect(migration).toContain('REFERENCES "Machine"("id")');
    expect(migration).toContain('REFERENCES "PrinterDevice"("id")');
  });
  test('does not touch QR token, sessions, or existing printer mappings', () => {
    expect(migration).not.toMatch(/UPDATE\s+"?PrinterQr"?/i);
    expect(migration).not.toMatch(/UPDATE\s+"?Session"?/i);
    expect(migration).not.toMatch(/publicCode/i);
    expect(migration).not.toMatch(/DELETE\s+FROM/i);
  });
});

describe('legacy QR runtime integration contract (static)', () => {
  const service = fs.readFileSync(path.join(__dirname, '../../src/services/printerQr.service.js'), 'utf8');
  const schema = fs.readFileSync(path.join(__dirname, '../../prisma/schema.prisma'), 'utf8');
  const restrictiveMigration = fs.readFileSync(path.join(__dirname, '../../prisma/migrations/20261128000020_legacy_printer_qr_binding_restrict_delete_actions/migration.sql'), 'utf8');
  test('schema and follow-up migration both preserve binding tombstones', () => {
    expect(restrictiveMigration).toContain('ON DELETE RESTRICT');
    expect((restrictiveMigration.match(/ON DELETE RESTRICT/g) || []).length).toBe(3);
    expect(schema).toContain('model LegacyPrinterQrBinding');
    expect(schema).toContain('onDelete: Restrict');
  });
  test('resolves aliases for machine-level legacy QR and uses child device in session', () => {
    expect(service).toContain('legacyPlaceholderDevice || !lockedQr.printerDeviceId');
    expect(service).toContain('printerDeviceId: legacyAliasDevice ? legacyAliasDevice.id');
    expect(service).toContain('getPrinterDeviceAvailability(qr.machine_id, session.printerDeviceId, prisma)');
  });
  test('public pre-scan metadata resolves approved alias and device-scoped telemetry', () => {
    expect(service).toContain('const bindings = qr.legacyQrBindings || []');
    expect(service).toContain('legacyQrBindings: {');
    expect(service).toContain('printerDevice: {');
    expect(service).toContain('getPrinterDeviceAvailability(qr.machine.id, effectiveDevice.id, prisma)');
    expect(service).toContain('Legacy QR alias is not active. Replace the QR before reuse.');
  });
});
