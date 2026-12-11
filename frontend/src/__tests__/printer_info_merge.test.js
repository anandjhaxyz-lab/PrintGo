import { describe, expect, it } from 'vitest';
import { mergePrinterInfoWithMachineStatus } from '../utils/printerInfo';

describe('customer printer identity across machine status events', () => {
  it('preserves the QR-bound child printer name when a parent machine event arrives', () => {
    const previous = {
      name: 'HP LaserJet M1136',
      model: 'HP LaserJet Professional M1136 MFP',
      location: 'Hyderabad',
    };
    const next = mergePrinterInfoWithMachineStatus(previous, {
      name: 'S3K Hyderabad Production',
      printerModel: 'Generic Machine Printer',
      isReady: true,
      status: 'ONLINE',
    });

    expect(next.name).toBe('HP LaserJet M1136');
    expect(next.model).toBe('HP LaserJet Professional M1136 MFP');
    expect(next.location).toBe('Hyderabad');
    expect(next.hardwareStatus).toBe('ONLINE');
    expect(next.isOnline).toBe(true);
  });

  it('uses machine status metadata when no QR printer identity is available', () => {
    const next = mergePrinterInfoWithMachineStatus(null, {
      name: 'S3K Hyderabad Production',
      location: 'Hyderabad',
      isOnline: true,
    });

    expect(next.name).toBe('S3K Hyderabad Production');
    expect(next.location).toBe('Hyderabad');
  });
});
