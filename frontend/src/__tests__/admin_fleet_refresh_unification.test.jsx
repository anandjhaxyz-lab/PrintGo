import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import axios from 'axios';
import { MemoryRouter } from 'react-router-dom';
import AdminDashboard from '../pages/AdminDashboard';
import { PrinterFleetApprovalPanel } from '../components/admin/views/PrinterFleetApprovalPanel';
import { getApiUrl } from '../utils/apiConfig';

vi.mock('axios', () => {
  const mockAxios = {
    get: vi.fn(),
    post: vi.fn(),
    put: vi.fn(),
    delete: vi.fn(),
    defaults: {
      headers: {
        common: {},
      },
    },
  };
  return { default: mockAxios };
});

const mockSocket = {
  on: vi.fn(),
  disconnect: vi.fn(),
};

vi.mock('socket.io-client', () => ({
  io: vi.fn(() => mockSocket),
}));

const sampleMachines = [
  {
    id: 'mach-s3k-hyd',
    name: 'S3K Hyderabad Production',
    location: 'Hyderabad',
    status: 'ACTIVE',
    isOnline: true,
    agentOnline: true,
    hardwareStatus: 'ONLINE',
    printerModel: 'EPSON L6460 Series',
    connectionType: 'Network',
    paymentMode: 'CASH_AT_COUNTER',
    printerStatuses: [{ paperStatus: 'OK', tonerStatus: 'OK', jamStatus: false }],
    printerDevices: [],
  },
];

const sampleDiscoveries = [
  {
    id: 'disc-epson-1',
    machineId: 'mach-s3k-hyd',
    windowsPrinterName: 'EPSON L6460 Series',
    driverName: 'EPSON L6460 Series',
    portName: '192.168.1.7',
    connectionType: 'Network',
    isDefault: true,
    reviewStatus: 'DISCOVERED',
    machine: { id: 'mach-s3k-hyd', name: 'S3K Hyderabad Production', location: 'Hyderabad' },
  },
];

const sampleDevices = [
  {
    id: 'dev-epson-1',
    machineId: 'mach-s3k-hyd',
    displayName: 'Epson L6460',
    windowsPrinterName: 'EPSON L6460 Series',
    connectionType: 'Network',
    portName: '192.168.1.7',
    status: 'ACTIVE',
    healthStatus: 'ONLINE',
    lastTelemetryAt: new Date().toISOString(),
    machine: { id: 'mach-s3k-hyd', name: 'S3K Hyderabad Production', location: 'Hyderabad' },
    activeQr: null,
    deviceQrEnabled: true,
  },
];

const countCalls = (pathFragment) =>
  axios.get.mock.calls.filter(([url]) => typeof url === 'string' && url.includes(pathFragment)).length;

const createDeferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

describe('Multi-Printer Fleet Refresh Unification', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.setItem('adminToken', 'mock-superadmin-jwt');

    axios.get.mockImplementation((url) => {
      if (url.includes('/api/auth/me')) {
        return Promise.resolve({
          data: {
            success: true,
            user: { id: 'admin-1', name: 'Super Admin', role: 'SUPERADMIN', email: 'admin@printgo.in' },
          },
        });
      }
      if (url.includes('/api/admin/analytics/overview')) {
        return Promise.resolve({
          data: {
            success: true,
            data: {
              orders: { total: 5, completed: 5, printing: 0, failed: 0, pendingPayment: 0 },
              financials: {
                grossCollections: 100,
                demoCollections: 0,
                totalRefunds: 0,
                netCollections: 100,
                successfulPayments: 5,
                pendingPayments: 0,
                averageOrderValue: 20,
                currency: 'INR',
              },
              hardware: { totalMachines: 1, activePrinters: 1, offlinePrinters: 0 },
            },
          },
        });
      }
      if (url.includes('/api/admin/machines')) {
        return Promise.resolve({ data: { success: true, data: { machines: sampleMachines } } });
      }
      if (url.includes('/api/admin/printer-qrs')) {
        return Promise.resolve({ data: { success: true, data: { qrs: [] } } });
      }
      if (url.includes('/api/admin/printer-discoveries')) {
        return Promise.resolve({ data: { success: true, data: { discoveries: sampleDiscoveries } } });
      }
      if (url.includes('/api/admin/printer-devices')) {
        return Promise.resolve({ data: { success: true, data: { devices: sampleDevices } } });
      }
      if (url.includes('/api/admin/companies')) {
        return Promise.resolve({ data: { success: true, data: { companies: [] } } });
      }
      return Promise.resolve({ data: { success: true, data: {} } });
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it('1. Topbar Refresh on Printers tab triggers overview, machines, printer-qrs, printer-devices, and printer-discoveries once each', async () => {
    render(
      <MemoryRouter initialEntries={['/admin?tab=printers']}>
        <AdminDashboard />
      </MemoryRouter>
    );

    await screen.findAllByText('S3K Hyderabad Production', {}, { timeout: 5000 });
    await screen.findByText('Epson L6460', {}, { timeout: 5000 });
    await waitFor(() => {
      expect(countCalls('/api/admin/companies')).toBeGreaterThanOrEqual(1);
    });

    axios.get.mockClear();

    const topbarRefreshBtn = screen.getByRole('button', { name: /^Refresh$/i });
    await act(async () => {
      fireEvent.click(topbarRefreshBtn);
    });

    await waitFor(() => {
      expect(countCalls('/api/admin/analytics/overview')).toBe(1);
      expect(countCalls('/api/admin/machines')).toBe(1);
      expect(countCalls('/api/admin/printer-qrs')).toBe(1);
      expect(countCalls('/api/admin/printer-devices')).toBe(1);
      expect(countCalls('/api/admin/printer-discoveries')).toBe(1);
    });
  });

  it('2. Refresh Fleet Status triggers machines, overview, printer-qrs, printer-devices, and printer-discoveries exactly once', async () => {
    render(
      <MemoryRouter initialEntries={['/admin?tab=printers']}>
        <AdminDashboard />
      </MemoryRouter>
    );

    await screen.findAllByText('S3K Hyderabad Production', {}, { timeout: 5000 });
    await screen.findByText('Epson L6460', {}, { timeout: 5000 });
    await waitFor(() => {
      expect(countCalls('/api/admin/companies')).toBeGreaterThanOrEqual(1);
    });

    axios.get.mockClear();

    const fleetStatusBtn = screen.getByRole('button', { name: /Refresh Fleet Status/i });
    await act(async () => {
      fireEvent.click(fleetStatusBtn);
    });

    await waitFor(() => {
      expect(countCalls('/api/admin/analytics/overview')).toBe(1);
      expect(countCalls('/api/admin/machines')).toBe(1);
      expect(countCalls('/api/admin/printer-qrs')).toBe(1);
      expect(countCalls('/api/admin/printer-devices')).toBe(1);
      expect(countCalls('/api/admin/printer-discoveries')).toBe(1);
    });
  });

  it('3. Multi-Printer Fleet Refresh triggers only printer-devices and printer-discoveries', async () => {
    render(
      <MemoryRouter initialEntries={['/admin?tab=printers']}>
        <AdminDashboard />
      </MemoryRouter>
    );

    await screen.findByText('Epson L6460', {}, { timeout: 5000 });
    await waitFor(() => {
      expect(countCalls('/api/admin/companies')).toBeGreaterThanOrEqual(1);
    });

    axios.get.mockClear();

    const devicesRefreshBtn = screen.getByRole('button', { name: /Refresh Devices/i });
    await act(async () => {
      fireEvent.click(devicesRefreshBtn);
    });

    await waitFor(() => {
      expect(countCalls('/api/admin/printer-devices')).toBe(1);
      expect(countCalls('/api/admin/printer-discoveries')).toBe(1);
    });

    expect(countCalls('/api/admin/machines')).toBe(0);
    expect(countCalls('/api/admin/analytics/overview')).toBe(0);
    expect(countCalls('/api/admin/printer-qrs')).toBe(0);
  });

  it('4. Topbar Refresh on a different dashboard tab does not trigger Fleet or QR requests', async () => {
    render(
      <MemoryRouter initialEntries={['/admin?tab=overview']}>
        <AdminDashboard />
      </MemoryRouter>
    );

    await screen.findByText('Executive Overview', {}, { timeout: 5000 });
    await waitFor(() => {
      expect(countCalls('/api/admin/companies')).toBeGreaterThanOrEqual(1);
    });

    axios.get.mockClear();

    const topbarRefreshBtn = screen.getByRole('button', { name: /^Refresh$/i });
    await act(async () => {
      fireEvent.click(topbarRefreshBtn);
    });

    await waitFor(() => {
      expect(countCalls('/api/admin/analytics/overview')).toBe(1);
      expect(countCalls('/api/admin/machines')).toBe(1);
    });

    expect(countCalls('/api/admin/printer-qrs')).toBe(0);
    expect(countCalls('/api/admin/printer-devices')).toBe(0);
    expect(countCalls('/api/admin/printer-discoveries')).toBe(0);
  });

  it('5. Displays Fleet error message and resets loading state when API fails', async () => {
    render(<PrinterFleetApprovalPanel currentUser={{ id: 'admin-1', role: 'SUPERADMIN' }} />);
    await screen.findByText('Epson L6460', {}, { timeout: 5000 });

    const deferred = createDeferred();
    axios.get.mockImplementationOnce(() => deferred.promise);
    axios.get.mockImplementationOnce(() => deferred.promise);

    const refreshDevicesBtn = screen.getByRole('button', { name: /Refresh Devices/i });
    fireEvent.click(refreshDevicesBtn);

    expect(refreshDevicesBtn).toBeDisabled();

    await act(async () => {
      deferred.reject({
        response: { data: { error: 'Fleet endpoint temporarily unavailable' } },
      });
    });

    expect(await screen.findByRole('alert')).toHaveTextContent('Fleet endpoint temporarily unavailable');
    expect(refreshDevicesBtn).not.toBeDisabled();
  });

  it('6a. Rapid repeated clicks on Topbar Refresh, Refresh Fleet Status, and Refresh Devices do not duplicate requests', async () => {
    render(
      <MemoryRouter initialEntries={['/admin?tab=printers']}>
        <AdminDashboard />
      </MemoryRouter>
    );

    await screen.findAllByText('S3K Hyderabad Production', {}, { timeout: 5000 });
    await screen.findByText('Epson L6460', {}, { timeout: 5000 });
    await waitFor(() => {
      expect(countCalls('/api/admin/companies')).toBeGreaterThanOrEqual(1);
    });

    axios.get.mockClear();

    // Hold all responses pending to simulate slow network during rapid double-clicks
    const pendingResolvers = [];
    axios.get.mockImplementation((url) => {
      if (url.includes('/api/admin/companies')) {
        return Promise.resolve({ data: { success: true, data: { companies: [] } } });
      }
      const deferred = createDeferred();
      pendingResolvers.push({ url, deferred });
      return deferred.promise;
    });

    const topbarRefreshBtn = screen.getByRole('button', { name: /^Refresh$/i });
    fireEvent.click(topbarRefreshBtn);
    fireEvent.click(topbarRefreshBtn);
    fireEvent.click(topbarRefreshBtn);

    await waitFor(() => {
      expect(countCalls('/api/admin/analytics/overview')).toBe(1);
      expect(countCalls('/api/admin/machines')).toBe(1);
      expect(countCalls('/api/admin/printer-qrs')).toBe(1);
      expect(countCalls('/api/admin/printer-devices')).toBe(1);
      expect(countCalls('/api/admin/printer-discoveries')).toBe(1);
    });

    await act(async () => {
      pendingResolvers.forEach(({ url, deferred }) => {
        if (url.includes('/api/admin/printer-devices')) {
          deferred.resolve({ data: { success: true, data: { devices: sampleDevices } } });
        } else if (url.includes('/api/admin/printer-discoveries')) {
          deferred.resolve({ data: { success: true, data: { discoveries: sampleDiscoveries } } });
        } else if (url.includes('/api/admin/machines')) {
          deferred.resolve({ data: { success: true, data: { machines: sampleMachines } } });
        } else {
          deferred.resolve({ data: { success: true, data: {} } });
        }
      });
    });
    await waitFor(() => {
      expect(topbarRefreshBtn).not.toBeDisabled();
    });

    axios.get.mockClear();
    const pendingStatusResolvers = [];
    axios.get.mockImplementation((url) => {
      if (url.includes('/api/admin/companies')) {
        return Promise.resolve({ data: { success: true, data: { companies: [] } } });
      }
      const deferred = createDeferred();
      pendingStatusResolvers.push({ url, deferred });
      return deferred.promise;
    });

    const fleetStatusBtn = screen.getByRole('button', { name: /Refresh Fleet Status/i });
    fireEvent.click(fleetStatusBtn);
    fireEvent.click(fleetStatusBtn);

    await waitFor(() => {
      expect(countCalls('/api/admin/analytics/overview')).toBe(1);
      expect(countCalls('/api/admin/machines')).toBe(1);
      expect(countCalls('/api/admin/printer-qrs')).toBe(1);
      expect(countCalls('/api/admin/printer-devices')).toBe(1);
      expect(countCalls('/api/admin/printer-discoveries')).toBe(1);
    });

    await act(async () => {
      pendingStatusResolvers.forEach(({ url, deferred }) => {
        if (url.includes('/api/admin/printer-devices')) {
          deferred.resolve({ data: { success: true, data: { devices: sampleDevices } } });
        } else if (url.includes('/api/admin/printer-discoveries')) {
          deferred.resolve({ data: { success: true, data: { discoveries: sampleDiscoveries } } });
        } else if (url.includes('/api/admin/machines')) {
          deferred.resolve({ data: { success: true, data: { machines: sampleMachines } } });
        } else {
          deferred.resolve({ data: { success: true, data: {} } });
        }
      });
    });
    await waitFor(() => {
      expect(fleetStatusBtn).not.toBeDisabled();
    });

    axios.get.mockClear();
    const pendingDeviceResolvers = [];
    axios.get.mockImplementation((url) => {
      const deferred = createDeferred();
      pendingDeviceResolvers.push({ url, deferred });
      return deferred.promise;
    });

    const devicesRefreshBtn = screen.getByRole('button', { name: /Refresh Devices/i });
    fireEvent.click(devicesRefreshBtn);
    fireEvent.click(devicesRefreshBtn);

    await waitFor(() => {
      expect(countCalls('/api/admin/printer-devices')).toBe(1);
      expect(countCalls('/api/admin/printer-discoveries')).toBe(1);
    });

    await act(async () => {
      pendingDeviceResolvers.forEach(({ url, deferred }) => {
        if (url.includes('/api/admin/printer-devices')) {
          deferred.resolve({ data: { success: true, data: { devices: sampleDevices } } });
        } else {
          deferred.resolve({ data: { success: true, data: { discoveries: sampleDiscoveries } } });
        }
      });
    });
    await waitFor(() => {
      expect(devicesRefreshBtn).not.toBeDisabled();
    });
  });

  it('6b. Discards stale out-of-order responses when a newer forced refresh resolves first', async () => {
    const staleDiscoveries = createDeferred();
    const staleDevices = createDeferred();
    const freshDiscoveries = createDeferred();
    const freshDevices = createDeferred();

    let callRound = 0;
    axios.get.mockImplementation((url) => {
      if (url.includes('/api/admin/printer-discoveries')) {
        callRound += 1;
        return callRound <= 1 ? staleDiscoveries.promise : freshDiscoveries.promise;
      }
      if (url.includes('/api/admin/printer-devices')) {
        return callRound <= 1 ? staleDevices.promise : freshDevices.promise;
      }
      return Promise.resolve({ data: { success: true, data: {} } });
    });

    const { rerender } = render(
      <PrinterFleetApprovalPanel currentUser={{ id: 'admin-1', role: 'SUPERADMIN' }} refreshKey={0} />
    );

    // Trigger post-approval forced refresh scenario by clicking Approve while initial request is pending
    // First resolve initial discovery only? Instead verify via forced refresh prop + approve mutation path:
    // Actually simulate initial pending -> approve triggers loadFleet({ force: true }) -> fresh resolves first -> stale resolves second
    await act(async () => {
      staleDiscoveries.resolve({ data: { success: true, data: { discoveries: sampleDiscoveries } } });
    });

    // Click Refresh Devices? No, let's test approve() after initial load, or test PrintersView refreshKey after stale mount!
    await act(async () => {
      staleDevices.resolve({ data: { success: true, data: { devices: sampleDevices } } });
    });
    expect(await screen.findByText('Epson L6460')).toBeInTheDocument();

    // Now test out-of-order between a manual refresh and a post-mutation forced refresh
    const slowRefreshDisc = createDeferred();
    const slowRefreshDev = createDeferred();
    const newerForcedDisc = createDeferred();
    const newerForcedDev = createDeferred();

    let discIdx = 0;
    let devIdx = 0;
    axios.get.mockImplementation((url) => {
      if (url.includes('/api/admin/printer-discoveries')) {
        discIdx += 1;
        return discIdx === 1 ? slowRefreshDisc.promise : newerForcedDisc.promise;
      }
      if (url.includes('/api/admin/printer-devices')) {
        devIdx += 1;
        return devIdx === 1 ? slowRefreshDev.promise : newerForcedDev.promise;
      }
      return Promise.resolve({ data: { success: true, data: {} } });
    });
    axios.post.mockResolvedValueOnce({
      data: { success: true, data: { device: { id: 'dev-canon-new', displayName: 'Canon Fresh' } } },
    });
    vi.spyOn(window, 'prompt').mockReturnValue('Canon Fresh');
    vi.spyOn(window, 'confirm').mockReturnValue(true);

    // Expand discoveries & trigger slow manual refresh
    const pendingQueueToggle = screen.getByRole('button', { name: /Pending Windows queue approvals/i });
    if (pendingQueueToggle.getAttribute('aria-expanded') !== 'true') fireEvent.click(pendingQueueToggle);
    fireEvent.click(screen.getByRole('button', { name: /Refresh Devices/i }));

    // Approve runs while slowRefresh is still in flight; approval triggers loadFleet({ force: true })
    fireEvent.click(screen.getByRole('button', { name: /Approve & Register Printer/i }));

    await waitFor(() => {
      expect(devIdx).toBe(2);
    });

    // Newer forced refresh resolves first with updated printer name
    await act(async () => {
      newerForcedDisc.resolve({ data: { success: true, data: { discoveries: [] } } });
      newerForcedDev.resolve({
        data: {
          success: true,
          data: {
            devices: [{ ...sampleDevices[0], displayName: 'Epson Fresh Authoritative' }],
          },
        },
      });
    });

    expect(await screen.findByText('Epson Fresh Authoritative')).toBeInTheDocument();

    // Stale manual refresh resolves later with old name — MUST be ignored
    await act(async () => {
      slowRefreshDisc.resolve({ data: { success: true, data: { discoveries: sampleDiscoveries } } });
      slowRefreshDev.resolve({
        data: {
          success: true,
          data: {
            devices: [{ ...sampleDevices[0], displayName: 'Epson Stale Old' }],
          },
        },
      });
    });

    expect(screen.getByText('Epson Fresh Authoritative')).toBeInTheDocument();
    expect(screen.queryByText('Epson Stale Old')).not.toBeInTheDocument();

    rerender(<PrinterFleetApprovalPanel currentUser={{ id: 'admin-1', role: 'SUPERADMIN' }} refreshKey={1} />);
  });

  it('7. Preserves getApiUrl() behavior across production, staging, and local dev', () => {
    expect(
      getApiUrl({
        envApiUrl: 'https://printgo-backend-production.onrender.com/',
        locationObj: { protocol: 'https:', hostname: 'printgo-frontend-production.onrender.com', port: '' },
      })
    ).toBe('https://printgo-backend-production.onrender.com');

    expect(
      getApiUrl({
        envApiUrl: 'https://printgo-backend-staging.onrender.com',
        locationObj: { protocol: 'https:', hostname: 'printgo-admin-staging.onrender.com', port: '' },
      })
    ).toBe('https://printgo-backend-staging.onrender.com');

    expect(
      getApiUrl({
        envApiUrl: '',
        locationObj: { protocol: 'http:', hostname: 'localhost', port: '5173' },
      })
    ).toBe('http://localhost:5000');
  });
});
