import { describe, it, expect } from 'vitest';
import {
  updatePrinterDeviceStatusFromSocketEvent,
  appendPrinterDeviceTelemetryHistory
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


describe('live kiosk telemetry from per-printer status events', () => {
  it('adds sanitized system telemetry to the live history', () => {
    const now = new Date('2026-12-02T00:00:05.000Z');
    const previous = [{
      printerName: 'Epson L6460',
      lastTelemetryAt: '2026-12-02T00:00:01.000Z',
      telemetry: { memoryUsage: '20.00%' },
      memVal: 20
    }];
    const event = {
      printerDeviceId: 'device-a',
      printerName: 'Canon',
      lastTelemetryAt: '2026-12-02T00:00:04.000Z',
      telemetry: {
        memoryUsage: '42.50%',
        uptime: '12345s',
        platform: 'win32',
        arch: 'x64'
      }
    };

    const next = appendPrinterDeviceTelemetryHistory(previous, event, now);

    expect(next).toHaveLength(2);
    expect(next[1]).toMatchObject({
      printerName: 'Canon',
      lastTelemetryAt: '2026-12-02T00:00:04.000Z',
      memVal: 42.5,
      telemetry: event.telemetry
    });
    expect(next[1].time).toBeTruthy();
  });

  it('ignores out-of-order device telemetry and events without a telemetry object', () => {
    const previous = [{
      printerName: 'Epson L6460',
      lastTelemetryAt: '2026-12-02T00:00:04.000Z',
      telemetry: { memoryUsage: '20.00%' },
      memVal: 20
    }];

    expect(appendPrinterDeviceTelemetryHistory(previous, {
      printerDeviceId: 'device-a',
      lastTelemetryAt: '2026-12-02T00:00:03.000Z',
      telemetry: { memoryUsage: '99.00%' }
    }, new Date('2026-12-02T00:00:05.000Z'))).toBe(previous);
    expect(appendPrinterDeviceTelemetryHistory(previous, {
      printerDeviceId: 'device-a',
      lastTelemetryAt: '2026-12-02T00:00:05.000Z'
    }, new Date('2026-12-02T00:00:05.000Z'))).toBe(previous);
  });
});


describe('duplicate-safe legacy telemetry compatibility broadcast', () => {
  it('does not append the same device sample twice when both socket event names arrive', () => {
    const now = new Date('2026-12-02T00:00:05.000Z');
    const sample = {
      printerName: 'Epson L6460',
      lastTelemetryAt: '2026-12-02T00:00:04.000Z',
      telemetry: {
        memoryUsage: '42.50%',
        uptime: '12345s',
        platform: 'win32',
        arch: 'x64'
      }
    };

    const fromDeviceEvent = appendPrinterDeviceTelemetryHistory([], {
      printerDeviceId: 'device-a',
      ...sample
    }, now);
    const fromCompatibilityEvent = appendPrinterDeviceTelemetryHistory(fromDeviceEvent, sample, now);

    expect(fromDeviceEvent).toHaveLength(1);
    expect(fromCompatibilityEvent).toBe(fromDeviceEvent);
  });
});
