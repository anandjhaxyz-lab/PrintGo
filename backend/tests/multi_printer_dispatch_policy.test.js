const {
  parseMachineAllowlist,
  isMultiPrinterDispatchEnabled
} = require('../src/utils/multiPrinterDispatchPolicy');

const HYDERABAD_MACHINE_ID = 'adaf9d75-973f-4504-a316-d97e4831e7e5';
const OTHER_MACHINE_ID = 'machine-other-production';

describe('machine-scoped multi-printer dispatch policy', () => {
  test('parses and de-duplicates comma-separated Machine IDs', () => {
    expect(parseMachineAllowlist(` ${HYDERABAD_MACHINE_ID},${OTHER_MACHINE_ID},${HYDERABAD_MACHINE_ID} `))
      .toEqual([HYDERABAD_MACHINE_ID, OTHER_MACHINE_ID]);
  });

  test('keeps dispatch disabled when the global feature flag is off', () => {
    expect(isMultiPrinterDispatchEnabled(HYDERABAD_MACHINE_ID, {
      NODE_ENV: 'production',
      ENABLE_MULTI_PRINTER_DISPATCH: 'false',
      MULTI_PRINTER_DISPATCH_MACHINE_IDS: HYDERABAD_MACHINE_ID
    })).toBe(false);
  });

  test('fails closed in production when the global flag has no explicit Machine allowlist', () => {
    expect(isMultiPrinterDispatchEnabled(HYDERABAD_MACHINE_ID, {
      NODE_ENV: 'production',
      ENABLE_MULTI_PRINTER_DISPATCH: 'true'
    })).toBe(false);
  });

  test('enables only the explicitly allowlisted Hyderabad Machine', () => {
    const env = {
      NODE_ENV: 'production',
      ENABLE_MULTI_PRINTER_DISPATCH: 'true',
      MULTI_PRINTER_DISPATCH_MACHINE_IDS: HYDERABAD_MACHINE_ID
    };

    expect(isMultiPrinterDispatchEnabled(HYDERABAD_MACHINE_ID, env)).toBe(true);
    expect(isMultiPrinterDispatchEnabled(OTHER_MACHINE_ID, env)).toBe(false);
    expect(isMultiPrinterDispatchEnabled(null, env)).toBe(false);
  });

  test('supports a deliberate wildcard for an approved full production rollout', () => {
    expect(isMultiPrinterDispatchEnabled(OTHER_MACHINE_ID, {
      NODE_ENV: 'production',
      ENABLE_MULTI_PRINTER_DISPATCH: 'true',
      MULTI_PRINTER_DISPATCH_MACHINE_IDS: '*'
    })).toBe(true);
  });

  test('preserves the existing global flag behavior outside production when no allowlist is set', () => {
    expect(isMultiPrinterDispatchEnabled(OTHER_MACHINE_ID, {
      NODE_ENV: 'test',
      ENABLE_MULTI_PRINTER_DISPATCH: 'true'
    })).toBe(true);
  });
});
