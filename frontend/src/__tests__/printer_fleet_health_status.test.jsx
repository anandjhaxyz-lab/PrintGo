import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act } from '@testing-library/react';
import axios from 'axios';
import { PrinterFleetApprovalPanel } from '../components/admin/views/PrinterFleetApprovalPanel';

vi.mock('axios', () => ({
  default: {
    get: vi.fn()
  }
}));

const storedTelemetryAt = new Date(Date.now() - 30_000).toISOString();
const printerDevice = {
  id: 'device-epson-1',
  displayName: 'Counter Epson',
  windowsPrinterName: 'Epson L6460',
  connectionType: 'USB',
  portName: 'USB019',
  status: 'ACTIVE',
  healthStatus: 'ONLINE',
  lastTelemetryAt: storedTelemetryAt,
  machine: { id: 'machine-1', name: 'Hyderabad Counter', location: 'Hyderabad' }
};

const currentUser = { id: 'admin-1', role: 'SUPERADMIN' };

beforeEach(() => {
  vi.clearAllMocks();
  axios.get.mockImplementation((url) => {
    if (url.includes('/api/admin/printer-discoveries')) {
      return Promise.resolve({ data: { success: true, data: { discoveries: [] } } });
    }
    if (url.includes('/api/admin/printer-devices')) {
      return Promise.resolve({
        data: {
          success: true,
          data: { devices: [{ ...printerDevice, lastTelemetryAt: new Date(Date.now() - 30_000).toISOString() }], deviceQrEnabled: false }
        }
      });
    }
    return Promise.resolve({ data: { success: true, data: [] } });
  });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('Printer fleet per-device health display', () => {
  it('shows a live Low Toner warning while keeping the printer ONLINE and dispatch-eligible', async () => {
    const printerDeviceStatuses = {
      'device-epson-1': {
        printerDeviceId: 'device-epson-1',
        healthStatus: 'ONLINE',
        isError: false,
        isWarning: true,
        warningMessage: 'Low Toner',
        lastTelemetryAt: new Date(Date.now() - 1_000).toISOString()
      }
    };

    render(<PrinterFleetApprovalPanel currentUser={currentUser} printerDeviceStatuses={printerDeviceStatuses} />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByText('Hardware health:')).toBeInTheDocument();
    expect(screen.getByText('ONLINE')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Warning: Low Toner. Printing remains available.');
    expect(screen.getByText(/Last telemetry:/i)).toBeInTheDocument();
  });

  it('ignores an out-of-order live status older than the persisted telemetry snapshot', async () => {
    const printerDeviceStatuses = {
      'device-epson-1': {
        printerDeviceId: 'device-epson-1',
        healthStatus: 'OFFLINE',
        isError: true,
        isWarning: false,
        errorMessage: 'Printer Offline',
        lastTelemetryAt: new Date(Date.now() - 31_000).toISOString()
      }
    };

    render(<PrinterFleetApprovalPanel currentUser={currentUser} printerDeviceStatuses={printerDeviceStatuses} />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByText('ONLINE')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('shows STALE rather than ONLINE when telemetry is older than 90 seconds', async () => {
    const staleDevice = {
      ...printerDevice,
      lastTelemetryAt: new Date(Date.now() - 120_000).toISOString()
    };
    axios.get.mockImplementation((url) => {
      if (url.includes('/api/admin/printer-discoveries')) {
        return Promise.resolve({ data: { success: true, data: { discoveries: [] } } });
      }
      if (url.includes('/api/admin/printer-devices')) {
        return Promise.resolve({ data: { success: true, data: { devices: [staleDevice], deviceQrEnabled: false } } });
      }
      return Promise.resolve({ data: { success: true, data: [] } });
    });

    render(<PrinterFleetApprovalPanel currentUser={currentUser} />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByText('STALE')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent(/No recent telemetry for more than 90 seconds/i);
    expect(screen.queryByText('ONLINE')).not.toBeInTheDocument();
  });

  it('automatically changes ONLINE to STALE when fresh telemetry stops arriving', async () => {
    vi.useFakeTimers();
    const fixedNow = new Date('2026-12-02T04:00:00.000Z');
    vi.setSystemTime(fixedNow);
    const nearExpiryDevice = {
      ...printerDevice,
      lastTelemetryAt: new Date(fixedNow.getTime() - 89_000).toISOString()
    };
    axios.get.mockImplementation((url) => {
      if (url.includes('/api/admin/printer-discoveries')) {
        return Promise.resolve({ data: { success: true, data: { discoveries: [] } } });
      }
      if (url.includes('/api/admin/printer-devices')) {
        return Promise.resolve({ data: { success: true, data: { devices: [nearExpiryDevice], deviceQrEnabled: false } } });
      }
      return Promise.resolve({ data: { success: true, data: [] } });
    });

    render(<PrinterFleetApprovalPanel currentUser={currentUser} />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByText('ONLINE')).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });

    expect(screen.getByText('STALE')).toBeInTheDocument();
    expect(screen.queryByText('ONLINE')).not.toBeInTheDocument();
  });

  it('does not show ONLINE when telemetry time is more than 30 seconds ahead of the Admin clock', async () => {
    const clockSkewedDevice = {
      ...printerDevice,
      lastTelemetryAt: new Date(Date.now() + 60_000).toISOString()
    };
    axios.get.mockImplementation((url) => {
      if (url.includes('/api/admin/printer-discoveries')) {
        return Promise.resolve({ data: { success: true, data: { discoveries: [] } } });
      }
      if (url.includes('/api/admin/printer-devices')) {
        return Promise.resolve({ data: { success: true, data: { devices: [clockSkewedDevice], deviceQrEnabled: false } } });
      }
      return Promise.resolve({ data: { success: true, data: [] } });
    });

    render(<PrinterFleetApprovalPanel currentUser={currentUser} />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByText('STALE')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent(/timestamp is ahead of this device clock/i);
    expect(screen.queryByText('ONLINE')).not.toBeInTheDocument();
  });

  it('does not display ONLINE when the server has no valid telemetry timestamp', async () => {
    const unknownDevice = { ...printerDevice, lastTelemetryAt: null };
    axios.get.mockImplementation((url) => {
      if (url.includes('/api/admin/printer-discoveries')) {
        return Promise.resolve({ data: { success: true, data: { discoveries: [] } } });
      }
      if (url.includes('/api/admin/printer-devices')) {
        return Promise.resolve({ data: { success: true, data: { devices: [unknownDevice], deviceQrEnabled: false } } });
      }
      return Promise.resolve({ data: { success: true, data: [] } });
    });

    render(<PrinterFleetApprovalPanel currentUser={currentUser} />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByText('UNKNOWN')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent(/No telemetry timestamp received/i);
    expect(screen.queryByText('ONLINE')).not.toBeInTheDocument();
  });
});
