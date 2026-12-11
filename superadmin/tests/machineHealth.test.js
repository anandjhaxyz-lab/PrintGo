import test from 'node:test';
import assert from 'node:assert/strict';
import { getMachineHardwareHealth } from '../src/utils/machineHealth.js';

test('prefers computed fleet hardwareStatus over stored machine healthStatus', () => {
  assert.equal(
    getMachineHardwareHealth({ hardwareStatus: 'ONLINE', healthStatus: 'UNKNOWN' }),
    'ONLINE'
  );
});

test('falls back to stored healthStatus for legacy API responses', () => {
  assert.equal(getMachineHardwareHealth({ healthStatus: 'PAPER_OUT' }), 'PAPER_OUT');
});

test('returns UNKNOWN when neither health field is available', () => {
  assert.equal(getMachineHardwareHealth({}), 'UNKNOWN');
  assert.equal(getMachineHardwareHealth(null), 'UNKNOWN');
});
