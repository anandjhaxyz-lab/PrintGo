import { describe, it, expect } from 'vitest';
import { isPlaceholderMachine } from '../utils/printerMachineVisibility';

const placeholder = {
  id: 'machine-placeholder',
  name: 'Main Shop Printer - Epson L6460 - Replacement',
  status: 'INACTIVE',
  printerModel: 'Unknown',
  connectionType: 'Unknown',
  lastOnline: null,
  isOnline: false,
  agentOnline: false,
  printerStatuses: [],
  printerDevices: []
};

describe('printer machine placeholder visibility', () => {
  it('hides only an inactive, unconfigured machine with no operational or QR history', () => {
    expect(isPlaceholderMachine(placeholder)).toBe(true);
  });

  it('keeps active machines visible even when their Agent is offline and model data is unknown', () => {
    expect(isPlaceholderMachine({ ...placeholder, status: 'ACTIVE' })).toBe(false);
  });

  it('keeps inactive provisioned machines visible when connection type is configured', () => {
    expect(isPlaceholderMachine({ ...placeholder, connectionType: 'USB' })).toBe(false);
  });

  it('keeps machines with telemetry history visible', () => {
    expect(isPlaceholderMachine({ ...placeholder, lastOnline: '2026-12-09T10:00:00.000Z' })).toBe(false);
    expect(isPlaceholderMachine({ ...placeholder, printerStatuses: [{ timestamp: '2026-12-09T10:00:00.000Z' }] })).toBe(false);
  });

  it('keeps machines with an active physical device or QR history visible', () => {
    expect(isPlaceholderMachine({ ...placeholder, printerDevices: [{ status: 'ACTIVE' }] })).toBe(false);
    expect(isPlaceholderMachine(placeholder, { hasQrHistory: true })).toBe(false);
    expect(isPlaceholderMachine(placeholder, { hasActiveDeviceQr: true })).toBe(false);
  });

  it('does not classify suspended or unknown-status machines as placeholders', () => {
    expect(isPlaceholderMachine({ ...placeholder, status: 'SUSPENDED' })).toBe(false);
    expect(isPlaceholderMachine({ ...placeholder, status: undefined })).toBe(false);
  });
});