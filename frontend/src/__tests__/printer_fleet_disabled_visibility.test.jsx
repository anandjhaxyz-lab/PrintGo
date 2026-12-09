import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import axios from 'axios';
import { PrinterFleetApprovalPanel } from '../components/admin/views/PrinterFleetApprovalPanel';

vi.mock('axios', () => ({
  default: {
    get: vi.fn(),
    post: vi.fn(),
    defaults: { headers: { common: {} } }
  }
}));

const currentUser = { id: 'admin-1', role: 'SUPERADMIN' };
const activeDevice = {
  id: 'device-active',
  displayName: 'Epson L6460',
  windowsPrinterName: 'EPSON L6460 Series',
  connectionType: 'NETWORK',
  portName: '192.168.1.7',
  status: 'ACTIVE',
  machineId: 'machine-1',
  machine: { id: 'machine-1', name: 'S3K Hyderabad Production', location: 'Hyderabad' },
  activeQr: null,
  deviceQrEnabled: false
};
const disabledDevice = {
  id: 'device-disabled',
  displayName: 'Canon LBP2900',
  windowsPrinterName: 'Canon LBP2900',
  connectionType: 'USB',
  portName: 'USB007',
  status: 'DISABLED',
  machineId: 'machine-1',
  machine: { id: 'machine-1', name: 'S3K Hyderabad Production', location: 'Hyderabad' },
  activeQr: null,
  deviceQrEnabled: false
};

beforeEach(() => {
  vi.clearAllMocks();
  axios.get.mockImplementation((url) => Promise.resolve({
    data: {
      success: true,
      data: {
        discoveries: [],
        devices: url.includes('/api/admin/printer-devices') ? [activeDevice, disabledDevice] : []
      }
    }
  }));
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('PrinterFleetApprovalPanel disabled-printer archive view', () => {
  it('hides disabled printers by default while keeping active devices visible', async () => {
    render(<PrinterFleetApprovalPanel currentUser={currentUser} />);

    expect(await screen.findByText('Epson L6460')).toBeInTheDocument();
    expect(screen.queryByText('Canon LBP2900')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Show disabled (1)' })).toBeInTheDocument();
  });

  it('reveals disabled printers on demand and keeps the enable action available', async () => {
    render(<PrinterFleetApprovalPanel currentUser={currentUser} />);

    fireEvent.click(await screen.findByRole('button', { name: 'Show disabled (1)' }));

    expect((await screen.findAllByText('Canon LBP2900')).length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: 'Enable printer' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Hide disabled' })).toBeInTheDocument();
  });
});