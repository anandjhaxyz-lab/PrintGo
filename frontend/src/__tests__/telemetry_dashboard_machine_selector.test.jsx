import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';

vi.mock('recharts', () => ({
  ResponsiveContainer: ({ children }) => <div data-testid="recharts-container">{children}</div>,
  LineChart: ({ children }) => <svg data-testid="recharts-linechart">{children}</svg>,
  CartesianGrid: ({ stroke }) => <g data-grid-stroke={stroke} />,
  XAxis: ({ stroke }) => <g data-xaxis-stroke={stroke} />,
  YAxis: ({ stroke }) => <g data-yaxis-stroke={stroke} />,
  Tooltip: ({ itemStyle }) => <g data-tooltip-item-color={itemStyle?.color} />,
  Line: ({ stroke, dot }) => <path data-line-stroke={stroke} data-dot-fill={dot?.fill} />
}));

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
    expect(html).toContain('var(--primary-color, #6366f1)');
    expect(html).toContain('var(--text-muted, #64748b)');
    expect(html).not.toContain('var(--primary)');
    expect(html).not.toContain('var(--text-secondary)');
  });

  it('uses valid theme tokens and light-surface fallbacks for icon, curve, dots, grid, and axes', () => {
    const html = renderToStaticMarkup(
      <TelemetryDashboard
        machines={[
          { id: 'machine-a', name: 'Main Shop Printer' },
          { id: 'machine-b', name: 'PR79-STAGING-SOAK' }
        ]}
        historyByMachine={{
          'machine-a': [
            { machineId: 'machine-a', lastTelemetryAt: '2026-12-14T14:47:07.000Z', time: '08:17:07 PM', memVal: 91.82, telemetry: { uptime: '407160s', memoryUsage: '91.82%', platform: 'win32', arch: 'x64' } },
            { machineId: 'machine-a', lastTelemetryAt: '2026-12-14T14:49:07.000Z', time: '08:19:07 PM', memVal: 86.82, telemetry: { uptime: '407280s', memoryUsage: '86.82%', platform: 'win32', arch: 'x64' } }
          ]
        }}
      />
    );

    expect(html).toContain('stroke="var(--primary-color, #6366f1)"');
    expect(html).toContain('data-line-stroke="var(--primary-color, #6366f1)"');
    expect(html).toContain('data-dot-fill="var(--primary-color, #6366f1)"');
    expect(html).toContain('data-grid-stroke="var(--gray-100, #f1f5f9)"');
    expect(html).toContain('data-xaxis-stroke="var(--text-muted, #64748b)"');
    expect(html).toContain('data-yaxis-stroke="var(--text-muted, #64748b)"');
    expect(html).toContain('data-tooltip-item-color="var(--primary-400, #818cf8)"');
    expect(html).not.toContain('var(--primary)');
    expect(html).not.toContain('var(--text-secondary)');
    expect(html).not.toContain('rgba(255,255,255,0.1)');
  });
});
