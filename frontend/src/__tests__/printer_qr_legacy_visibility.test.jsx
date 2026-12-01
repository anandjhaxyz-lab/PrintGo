import { describe, it, expect } from 'vitest';
import {
  getMachineIdsWithActiveDeviceQr,
  shouldShowLegacyCounterQr
} from '../utils/printerQrVisibility';

describe('legacy counter QR visibility in multi-printer mode', () => {
  it('recognizes a machine with an active physical-printer QR', () => {
    const machineIds = getMachineIdsWithActiveDeviceQr([
      {
        id: 'device-epson',
        machineId: 'machine-main-shop',
        status: 'ACTIVE',
        activeQr: { status: 'ACTIVE' }
      },
      {
        id: 'device-hp',
        machineId: 'machine-main-shop',
        status: 'ACTIVE',
        activeQr: null
      },
      {
        id: 'device-disabled',
        machineId: 'machine-other',
        status: 'DISABLED',
        activeQr: { status: 'ACTIVE' }
      }
    ]);

    expect(machineIds.has('machine-main-shop')).toBe(true);
    expect(machineIds.has('machine-other')).toBe(false);
  });

  it('hides a revoked legacy placeholder QR when a physical printer already has its own QR', () => {
    expect(shouldShowLegacyCounterQr({
      machineHasActiveDeviceQr: true,
      qrStatus: 'REVOKED'
    })).toBe(false);
  });

  it('keeps an active machine-level QR visible and preserves legacy behavior for single-printer machines', () => {
    expect(shouldShowLegacyCounterQr({
      machineHasActiveDeviceQr: true,
      qrStatus: 'ACTIVE'
    })).toBe(true);
    expect(shouldShowLegacyCounterQr({
      machineHasActiveDeviceQr: false,
      qrStatus: 'REVOKED'
    })).toBe(true);
  });
});
