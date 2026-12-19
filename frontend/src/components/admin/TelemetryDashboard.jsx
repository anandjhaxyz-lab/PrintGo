import React, { useEffect, useMemo, useState } from 'react';
import { LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer } from 'recharts';
import { Activity, Server, Cpu, HardDrive } from 'lucide-react';

export const TelemetryDashboard = ({ machines = [], historyByMachine = {} }) => {
  const machineOptions = useMemo(() => {
    if (machines.length > 0) return machines.filter(machine => machine?.id);
    return Object.keys(historyByMachine).map(id => ({ id, name: id }));
  }, [machines, historyByMachine]);

  const [selectedMachineId, setSelectedMachineId] = useState(() => machineOptions[0]?.id || '');

  useEffect(() => {
    if (!machineOptions.some(machine => machine.id === selectedMachineId)) {
      setSelectedMachineId(machineOptions[0]?.id || '');
    }
  }, [machineOptions, selectedMachineId]);

  const selectedMachine = machineOptions.find(machine => machine.id === selectedMachineId);
  const history = Array.isArray(historyByMachine[selectedMachineId])
    ? historyByMachine[selectedMachineId]
    : [];
  const latest = history[history.length - 1];

  const formatUptime = (secondsStr) => {
    const totalSeconds = parseInt(secondsStr, 10);
    if (isNaN(totalSeconds)) return 'N/A';
    const days = Math.floor(totalSeconds / (3600 * 24));
    const hours = Math.floor(totalSeconds % (3600 * 24) / 3600);
    const mins = Math.floor(totalSeconds % 3600 / 60);
    return `${days}d ${hours}h ${mins}m`;
  };

  return (
    <div className="glass-panel" style={{ marginTop: '24px' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap', marginBottom: '16px' }}>
        <h2 style={{ fontSize: '1.25rem', margin: 0, display: 'flex', alignItems: 'center', gap: '8px' }}>
          <Activity size={20} color="var(--primary-color, #6366f1)" />
          Live Kiosk Telemetry
        </h2>
        {machineOptions.length > 1 ? (
          <label style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: '8px', color: 'var(--text-muted, #64748b)', fontSize: '0.875rem' }}>
            Machine
            <select
              aria-label="Select kiosk machine for telemetry"
              value={selectedMachineId}
              onChange={event => setSelectedMachineId(event.target.value)}
              style={{ maxWidth: '280px', padding: '7px 10px', borderRadius: '8px', border: '1px solid var(--border-color, #cbd5e1)', background: 'var(--surface, #fff)', color: 'inherit' }}
            >
              {machineOptions.map(machine => (
                <option key={machine.id} value={machine.id}>{machine.name || machine.id}</option>
              ))}
            </select>
          </label>
        ) : selectedMachine ? (
          <span style={{ marginLeft: 'auto', fontSize: '0.875rem', color: 'var(--text-muted, #64748b)' }}>
            Machine: {selectedMachine.name || selectedMachine.id}
          </span>
        ) : null}
      </div>

      {!selectedMachineId || !latest ? (
        <div style={{ padding: '2rem', textAlign: 'center', color: 'var(--text-muted, #64748b)' }}>
          {selectedMachineId
            ? `Waiting for host telemetry from ${selectedMachine?.name || 'this machine'}…`
            : 'No kiosk machines available for telemetry.'}
        </div>
      ) : (
        <div key={selectedMachineId}>
          <div className="stats-grid" style={{ marginBottom: '24px' }}>
            <div className="stat-card" style={{ background: 'rgba(255,255,255,0.05)' }}>
              <div className="stat-header">
                Uptime
                <div className="icon-wrapper"><Server size={18} /></div>
              </div>
              <div className="stat-value" style={{ fontSize: '1.25rem' }}>
                {formatUptime(latest.telemetry?.uptime)}
              </div>
            </div>

            <div className="stat-card" style={{ background: 'rgba(255,255,255,0.05)' }}>
              <div className="stat-header">
                Memory Usage
                <div className="icon-wrapper"><HardDrive size={18} /></div>
              </div>
              <div className="stat-value" style={{ fontSize: '1.25rem' }}>
                {latest.telemetry?.memoryUsage || 'N/A'}
              </div>
            </div>

            <div className="stat-card" style={{ background: 'rgba(255,255,255,0.05)' }}>
              <div className="stat-header">
                Hardware / OS
                <div className="icon-wrapper"><Cpu size={18} /></div>
              </div>
              <div className="stat-value" style={{ fontSize: '1.25rem' }}>
                {latest.telemetry?.platform || 'N/A'} / {latest.telemetry?.arch || 'N/A'}
              </div>
            </div>
          </div>

          <div style={{ height: '250px', width: '100%', marginTop: '16px' }}>
            <ResponsiveContainer width="100%" height="100%">
              <LineChart data={history} margin={{ top: 5, right: 20, bottom: 5, left: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="var(--gray-100, #f1f5f9)" />
                <XAxis dataKey="time" stroke="var(--text-muted, #64748b)" fontSize={12} tickMargin={10} />
                <YAxis stroke="var(--text-muted, #64748b)" fontSize={12} domain={[0, 100]} tickFormatter={(val) => `${val}%`} />
                <Tooltip
                  contentStyle={{ background: '#1e293b', border: 'none', borderRadius: '8px', color: '#fff' }}
                  itemStyle={{ color: 'var(--primary-400, #818cf8)' }}
                />
                <Line
                  type="monotone"
                  dataKey="memVal"
                  stroke="var(--primary-color, #6366f1)"
                  strokeWidth={2}
                  dot={{ r: 3, fill: 'var(--primary-color, #6366f1)' }}
                  activeDot={{ r: 6 }}
                  name="Memory Usage %"
                  isAnimationActive={false}
                />
              </LineChart>
            </ResponsiveContainer>
          </div>
        </div>
      )}
    </div>
  );
};
