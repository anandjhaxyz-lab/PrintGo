import { describe, it, expect } from 'vitest';
import { isPlaceholderMachine } from '../utils/printerMachineVisibility';

const emptyOfflineMachine = {
  id: 'machine-placeholder',
  name: 'Main Shop Printer - Epson L6460',
  status: 'ACTIVE',
  printerModel: 'Unknown',
  connectionType: 'Unknown',
  lastOnline: '2026-12-06T10:00:00.000Z',
  isOnline: false,
  agentOnline: false,
  printerStatuses: [{ timestamp: '2026-12-06T10:00:00.000Z', isOnline: false }],
  printerDevices: []
};

describe('printer machine placeholder visibility', () => {
  it('archives an empty offline machine even when it has stale heartbeat and telemetry history', () => {
    expect(isPlaceholderMachine(emptyOfflineMachine)).toBe(true);
  });

  it('archives an inactive unconfigured machine with no current printer resources', () => {
    expect(isPlaceholderMachine({ ...emptyOfflineMachine, status: 'INACTIVE', lastOnline: null, printerStatuses: [] })).toBe(true);
  });

  it('keeps a machine visible when its Agent is currently online', () => {
    expect(isPlaceholderMachine({ ...emptyOfflineMachine, agentOnline: true })).toBe(false);
    expect(isPlaceholderMachine({ ...emptyOfflineMachine, isOnline: true })).toBe(false);
  });

  it('keeps a machine visible when it has an approved physical printer and exact Windows queue mapping', () => {
    expect(isPlaceholderMachine({
      ...emptyOfflineMachine,
      printerDevices: [{
        id: 'device-1',
        status: 'ACTIVE',
        approvedAt: '2026-12-09T10:00:00.000Z',
        windowsPrinterName: 'EPSON L6460 Series'
      }]
    })).toBe(false);
  });

  it('does not treat an ACTIVE but unapproved or unbound placeholder child as a physical printer', () => {
    expect(isPlaceholderMachine({
      ...emptyOfflineMachine,
      printerDevices: [{ id: 'device-unapproved', status: 'ACTIVE', approvedAt: null, windowsPrinterName: null }]
    })).toBe(true);
    expect(isPlaceholderMachine({
      ...emptyOfflineMachine,
      printerDevices: [{ id: 'device-no-queue', status: 'ACTIVE', approvedAt: '2026-12-09T10:00:00.000Z', windowsPrinterName: '  ' }]
    })).toBe(true);
  });

  it('keeps a machine visible when it has an active legacy or device QR', () => {
    expect(isPlaceholderMachine(emptyOfflineMachine, { hasActiveQr: true })).toBe(false);
    expect(isPlaceholderMachine(emptyOfflineMachine, { hasActiveDeviceQr: true })).toBe(false);
  });

  it('keeps provisioned/configured machines visible', () => {
    expect(isPlaceholderMachine({ ...emptyOfflineMachine, connectionType: 'USB' })).toBe(false);
    expect(isPlaceholderMachine({ ...emptyOfflineMachine, printerModel: 'Epson L6460' })).toBe(false);
  });

  it('archives a suspended placeholder with no current printer identity', () => {
    expect(isPlaceholderMachine({ ...emptyOfflineMachine, status: 'SUSPENDED' })).toBe(true);
  });

  it('keeps a suspended machine visible when it has an approved physical printer', () => {
    expect(isPlaceholderMachine({
      ...emptyOfflineMachine,
      status: 'SUSPENDED',
      printerDevices: [{
        id: 'device-suspended',
        status: 'ACTIVE',
        approvedAt: '2026-12-09T10:00:00.000Z',
        windowsPrinterName: 'EPSON L6460 Series'
      }]
    })).toBe(false);
  });

  it('keeps a suspended machine visible when it has an active QR identity', () => {
    expect(isPlaceholderMachine(
      { ...emptyOfflineMachine, status: 'SUSPENDED' },
      { hasActiveQr: true }
    )).toBe(false);
  });
});