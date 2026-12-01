import { describe, it, expect } from 'vitest';
import { updatePrinterDeviceStatusFromSocketEvent } from '../utils/printerDeviceTelemetry';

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
