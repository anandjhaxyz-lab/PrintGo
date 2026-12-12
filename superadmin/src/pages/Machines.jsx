import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../context/AuthContext';
import { AlertCircle, CheckCircle2, MonitorSmartphone, Printer, RefreshCw } from 'lucide-react';

const adminConsoleUrl = (import.meta.env.VITE_ADMIN_CONSOLE_URL || '').trim();
const getMachinePrinters = (machine) => Array.isArray(machine?.printerDevices) ? machine.printerDevices : [];
const getApprovedPrinterCount = (machine) => getMachinePrinters(machine).filter((device) =>
  device?.status === 'ACTIVE' && typeof device?.windowsPrinterName === 'string' && device.windowsPrinterName.trim()
).length;

export default function Machines() {
  const [machines, setMachines] = useState([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');

  const fetchMachines = useCallback(async () => {
    setRefreshing(true);
    setError('');
    try {
      const res = await api.get('/admin/machines');
      const rows = res.data?.data?.machines ?? res.data?.machines ?? [];
      setMachines(Array.isArray(rows) ? rows : []);
    } catch (fetchError) {
      setError(fetchError.response?.data?.error || fetchError.response?.data?.message || fetchError.message || 'Failed to load machine inventory.');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => { fetchMachines(); }, [fetchMachines]);

  const totals = useMemo(() => ({
    machines: machines.length,
    online: machines.filter((machine) => machine.agentOnline === true).length,
    printers: machines.reduce((sum, machine) => sum + getApprovedPrinterCount(machine), 0),
    withoutPrinter: machines.filter((machine) => getApprovedPrinterCount(machine) === 0).length
  }), [machines]);

  const badge = (label, tone = 'neutral') => (
    <span className={'badge ' + (tone === 'success' ? 'success' : tone === 'danger' ? 'danger' : '')} style={{ whiteSpace: 'nowrap' }}>{label || 'Unknown'}</span>
  );

  return (
    <div className="glass-panel">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '16px', flexWrap: 'wrap', marginBottom: '22px' }}>
        <div>
          <h1 style={{ marginBottom: '6px' }}>Machine Fleet</h1>
          <p className="subtitle" style={{ marginBottom: 0 }}>Windows PCs and their connected Printer Agents. Physical printers are tracked separately.</p>
        </div>
        <button type="button" onClick={fetchMachines} disabled={refreshing} style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', background: 'var(--accent)', color: 'white', border: 'none', padding: '10px 14px', borderRadius: '8px', cursor: refreshing ? 'wait' : 'pointer', fontWeight: 600 }}>
          <RefreshCw size={15} className={refreshing ? 'animate-spin' : ''} /> Refresh fleet
        </button>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: '12px', marginBottom: '20px' }}>
        {[
          { label: 'Windows Machines', value: totals.machines, icon: MonitorSmartphone },
          { label: 'Agent online', value: totals.online, icon: CheckCircle2 },
          { label: 'Approved physical printers', value: totals.printers, icon: Printer },
          { label: 'Machines without approved printer', value: totals.withoutPrinter, icon: AlertCircle }
        ].map((item) => (
          <div key={item.label} style={{ border: '1px solid var(--border-color, #334155)', borderRadius: '10px', padding: '14px', minWidth: 0 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', color: 'var(--text-secondary)', fontSize: '0.78rem' }}><item.icon size={16} />{item.label}</div>
            <div style={{ fontSize: '1.6rem', fontWeight: 700, marginTop: '7px' }}>{item.value}</div>
          </div>
        ))}
      </div>

      <section style={{ border: '1px solid rgba(59,130,246,0.35)', background: 'rgba(59,130,246,0.07)', borderRadius: '10px', padding: '14px 16px', marginBottom: '20px' }}>
        <h2 style={{ fontSize: '0.95rem', margin: '0 0 8px' }}>Commissioning workflow</h2>
        <ol style={{ margin: '0 0 10px', paddingLeft: '20px', color: 'var(--text-secondary)', fontSize: '0.82rem', lineHeight: 1.7 }}>
          <li>Provision the Windows Machine and securely save its one-time Machine Key.</li>
          <li>Connect its Agent and wait for printer discovery.</li>
          <li>Approve each exact Windows printer queue separately.</li>
          <li>Issue a permanent QR for each approved physical printer.</li>
        </ol>
        <p style={{ margin: 0, color: 'var(--text-secondary)', fontSize: '0.78rem' }}>
          A Machine is not a printer. A <strong>DISCOVERY_REQUIRED</strong> placeholder is not a confirmed physical device. Legacy Machine QR and per-printer QR are different identifiers.
        </p>
        {adminConsoleUrl ? (
          <a href={adminConsoleUrl} target="_blank" rel="noreferrer" style={{ display: 'inline-flex', marginTop: '12px', color: 'var(--accent)', fontWeight: 700, fontSize: '0.82rem' }}>
            Open Admin Console â†’ Printers
          </a>
        ) : (
          <p style={{ margin: '10px 0 0', fontSize: '0.75rem', color: 'var(--text-secondary)' }}>
            Printer discovery approvals and per-printer QR management are performed in Admin Console â†’ Printers.
          </p>
        )}
      </section>

      {error && <div role="alert" style={{ background: 'rgba(239,68,68,0.1)', color: 'var(--danger)', padding: '10px 12px', borderRadius: '8px', marginBottom: '14px' }}>{error}</div>}

      <div className="table-container machine-table-container">
        {loading ? <p>Loading machine inventory...</p> : (
          <table>
            <thead>
              <tr>
                <th>Machine / Windows PC</th><th>Company</th><th>Location</th><th>Machine status</th><th>Agent connection</th><th>Printer readiness</th><th>Approved printers</th><th>Setup state</th>
              </tr>
            </thead>
            <tbody>
              {machines.map((machine) => {
                const approvedCount = getApprovedPrinterCount(machine);
                const agentOnline = machine.agentOnline === true;
                return (
                  <tr key={machine.id}>
                    <td style={{ fontWeight: 600 }}>{machine.name || 'Unnamed Machine'}</td>
                    <td>{machine.company?.name || 'Unassigned'}</td>
                    <td>{machine.location || 'Location not set'}</td>
                    <td>{badge(machine.status, machine.status === 'ACTIVE' ? 'success' : 'neutral')}</td>
                    <td>{badge(agentOnline ? 'Agent online' : 'Agent offline / unknown', agentOnline ? 'success' : 'danger')}</td>
                    <td>{badge(machine.isOnline === true ? 'Ready' : (machine.hardwareStatus || 'Not ready'), machine.isOnline === true ? 'success' : 'neutral')}
                      {machine.statusMessage && <div style={{ color: 'var(--text-secondary)', fontSize: '0.7rem', marginTop: '4px' }}>{machine.statusMessage}</div>}
                    </td>
                    <td>{approvedCount}</td>
                    <td>{approvedCount > 0 ? badge('Physical printer registered', 'success') : badge('No approved printer')}</td>
                  </tr>
                );
              })}
              {machines.length === 0 && <tr><td colSpan="8" style={{ textAlign: 'center', padding: '24px', color: 'var(--text-secondary)' }}>No machines provisioned.</td></tr>}
            </tbody>
          </table>
        )}
      </div>
      <div className="mobile-machine-list" aria-label="Machine inventory">
        {machines.map((machine) => {
          const approvedCount = getApprovedPrinterCount(machine);
          const agentOnline = machine.agentOnline === true;
          return (
            <article className="mobile-machine-card" key={machine.id}>
              <div className="mobile-machine-card-heading">
                <strong>{machine.name || 'Unnamed Machine'}</strong>
                {badge(machine.status, machine.status === 'ACTIVE' ? 'success' : 'neutral')}
              </div>
              <dl className="mobile-machine-details">
                <div><dt>Company</dt><dd>{machine.company?.name || 'Unassigned'}</dd></div>
                <div><dt>Location</dt><dd>{machine.location || 'Location not set'}</dd></div>
                <div><dt>Agent connection</dt><dd>{badge(agentOnline ? 'Agent online' : 'Agent offline / unknown', agentOnline ? 'success' : 'danger')}</dd></div>
                <div><dt>Printer readiness</dt><dd>{badge(machine.isOnline === true ? 'Ready' : (machine.hardwareStatus || 'Not ready'), machine.isOnline === true ? 'success' : 'neutral')}{machine.statusMessage && <span className="mobile-machine-status-message">{machine.statusMessage}</span>}</dd></div>
                <div><dt>Approved physical printers</dt><dd>{approvedCount}</dd></div>
                <div><dt>Setup state</dt><dd>{approvedCount > 0 ? badge('Physical printer registered', 'success') : badge('No approved printer')}</dd></div>
              </dl>
            </article>
          );
        })}
        {!loading && machines.length === 0 && <p className="mobile-machine-empty">No machines provisioned.</p>}
      </div>      <p style={{ marginTop: '12px', color: 'var(--text-secondary)', fontSize: '0.72rem' }}>
        Machine Keys are never displayed in this inventory. The key is shown only once at provisioning.
      </p>
    </div>
  );
}