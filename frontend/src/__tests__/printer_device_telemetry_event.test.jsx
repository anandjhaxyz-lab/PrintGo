import { describe, it, expect } from 'vitest';
import {
  updatePrinterDeviceStatusFromSocketEvent,
  appendKioskTelemetryHistory
} from '../utils/printerDeviceTelemetry';

describe('per-printer telemetry socket event ordering', () => {
  it('updates only the matching printerDeviceId', () => {
    const previous = {
      'device-a': { printerDeviceId: 'device-a', healthStatus: 'ONLINE', lastTelemetryAt: '2026-12-02T00:00:01.000Z' },
      'device-b': { printerDeviceId: 'device-b', healthStatus: 'OFFLINE', lastTelemetryAt: '2026-12-02T00:00:01.000Z' }
    };
    const incoming = {
      printerDeviceId: 'device-a',
      healthStatus: 'OFFLINE',
      isError: true,
      lastTelemetryAt: '2026-12-02T00:00:02.000Z'
    };

    const next = updatePrinterDeviceStatusFromSocketEvent(previous, incoming);

    expect(next['device-a']).toBe(incoming);
    expect(next['device-b']).toBe(previous['device-b']);
  });

  it('ignores an older event so it cannot replace newer printer health', () => {
    const previous = {
      'device-a': { printerDeviceId: 'device-a', healthStatus: 'ONLINE', lastTelemetryAt: '2026-12-02T00:00:03.000Z' }
    };
    const incoming = {
      printerDeviceId: 'device-a',
      healthStatus: 'OFFLINE',
      isError: true,
      lastTelemetryAt: '2026-12-02T00:00:02.000Z'
    };

    expect(updatePrinterDeviceStatusFromSocketEvent(previous, incoming)).toBe(previous);
  });

  it('rejects missing IDs and invalid timestamps without changing current state', () => {
    const previous = {
      'device-a': { printerDeviceId: 'device-a', healthStatus: 'ONLINE', lastTelemetryAt: '2026-12-02T00:00:03.000Z' }
    };

    expect(updatePrinterDeviceStatusFromSocketEvent(previous, { healthStatus: 'OFFLINE' })).toBe(previous);
    expect(updatePrinterDeviceStatusFromSocketEvent(previous, {
      printerDeviceId: 'device-a',
      healthStatus: 'OFFLINE',
      lastTelemetryAt: 'not-a-timestamp'
    })).toBe(previous);
  });
});

describe('machine-scoped live kiosk host telemetry', () => {
  const sample = (machineId, lastTelemetryAt, memoryUsage, printerDeviceId) => ({
    machineId,
    printerDeviceId,
    printerName: printerDeviceId,
    lastTelemetryAt,
    telemetry: {
      memoryUsage,
      uptime: '12345s',
      platform: 'win32',
      arch: 'x64'
    }
  });

  it('keeps separate histories for two kiosk machines', () => {
    const now = new Date('2026-12-02T00:00:05.000Z');
    const first = appendKioskTelemetryHistory({}, sample('machine-a', '2026-12-02T00:00:01.100Z', '20.00%', 'epson'), now);
    const next = appendKioskTelemetryHistory(first, sample('machine-b', '2026-12-02T00:00:01.200Z', '42.50%', 'canon'), now);

    expect(next['machine-a']).toHaveLength(1);
    expect(next['machine-b']).toHaveLength(1);
    expect(next['machine-a'][0].memVal).toBe(20);
    expect(next['machine-b'][0].memVal).toBe(42.5);
    expect(next['machine-a'][0].machineId).toBe('machine-a');
  });

  it('records one host sample for a three-printer sweep within the same second', () => {
    const now = new Date('2026-12-02T00:00:05.000Z');
    const epson = appendKioskTelemetryHistory({}, sample('machine-a', '2026-12-02T00:00:04.100Z', '42.50%', 'epson'), now);
    const hp = appendKioskTelemetryHistory(epson, sample('machine-a', '2026-12-02T00:00:04.300Z', '42.50%', 'hp'), now);
    const canon = appendKioskTelemetryHistory(hp, sample('machine-a', '2026-12-02T00:00:04.700Z', '42.50%', 'canon'), now);

    expect(epson['machine-a']).toHaveLength(1);
    expect(hp).toBe(epson);
    expect(canon).toBe(epson);
    expect(canon['machine-a'][0]).not.toHaveProperty('printerName');
    expect(canon['machine-a'][0].telemetry.memoryUsage).toBe('42.50%');
  });

  it('rejects out-of-order samples per machine without blocking another machine', () => {
    const now = new Date('2026-12-02T00:00:05.000Z');
    const first = appendKioskTelemetryHistory({}, sample('machine-a', '2026-12-02T00:00:04.100Z', '20.00%'), now);
    const stale = appendKioskTelemetryHistory(first, sample('machine-a', '2026-12-02T00:00:03.900Z', '99.00%'), now);
    const otherMachine = appendKioskTelemetryHistory(stale, sample('machine-b', '2026-12-02T00:00:03.900Z', '55.00%'), now);

    expect(stale).toBe(first);
    expect(otherMachine['machine-a']).toHaveLength(1);
    expect(otherMachine['machine-b']).toHaveLength(1);
  });

  it('deduplicates the same host sample received from all three socket event names', () => {
    const now = new Date('2026-12-02T00:00:05.000Z');
    const statusUpdate = sample('machine-a', '2026-12-02T00:00:04.000Z', '42.50%', 'epson');
    const deviceStatusUpdate = sample('machine-a', '2026-12-02T00:00:04.000Z', '42.50%', 'hp');
    const kioskTelemetry = sample('machine-a', '2026-12-02T00:00:04.000Z', '42.50%', 'canon');

    const first = appendKioskTelemetryHistory({}, statusUpdate, now);
    const second = appendKioskTelemetryHistory(first, deviceStatusUpdate, now);
    const third = appendKioskTelemetryHistory(second, kioskTelemetry, now);

    expect(first['machine-a']).toHaveLength(1);
    expect(second).toBe(first);
    expect(third).toBe(first);
  });

  it('ignores missing machine identity and non-telemetry events', () => {
    const previous = {};
    expect(appendKioskTelemetryHistory(previous, sample('', '2026-12-02T00:00:04.000Z', '42.50%'), new Date())).toBe(previous);
    expect(appendKioskTelemetryHistory(previous, { machineId: 'machine-a' }, new Date())).toBe(previous);
  });
});
