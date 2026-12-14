import React from 'react';
import { describe, it, expect } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { TelemetryDashboard } from '../components/admin/TelemetryDashboard.jsx';

describe('machine-scoped kiosk telemetry dashboard', () => {
  it('offers a selector containing each machine when multiple machines exist', () => {
    const html = renderToStaticMarkup(
      <TelemetryDashboard
        machines={[
          { id: 'machine-a', name: 'Main Shop Epson' },
          { id: 'machine-b', name: 'Back Office HP' }
        ]}
        historyByMachine={{
          'machine-a': [{ machineId: 'machine-a', lastTelemetryAt: '2026-12-14T10:00:00.000Z', time: '10:00:00', memVal: 25, telemetry: { uptime: '3600s', memoryUsage: '25%', platform: 'win32', arch: 'x64' } }],
          'machine-b': [{ machineId: 'machine-b', lastTelemetryAt: '2026-12-14T10:00:00.000Z', time: '10:00:00', memVal: 75, telemetry: { uptime: '7200s', memoryUsage: '75%', platform: 'win32', arch: 'x64' } }]
        }}
      />
    );

    expect(html).toContain('Select kiosk machine for telemetry');
    expect(html).toContain('Main Shop Epson');
    expect(html).toContain('Back Office HP');
    expect(html).toContain('25%');
    expect(html).not.toContain('75%');
  });

  it('shows a waiting state when a selected machine has no host samples yet', () => {
    const html = renderToStaticMarkup(
      <TelemetryDashboard
        machines={[{ id: 'machine-a', name: 'Main Shop Epson' }]}
        historyByMachine={{}}
      />
    );

    expect(html).toContain('Waiting for host telemetry from Main Shop Epson');
  });
});