import React, { useCallback, useEffect, useState } from 'react';
import axios from 'axios';
import { Archive, RotateCcw, RefreshCw } from 'lucide-react';

const API_URL = import.meta.env.VITE_API_URL || '';

export const MachineArchivePanel = ({ currentUser }) => {
  const [machines, setMachines] = useState([]);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState('');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    if (currentUser?.role !== 'SUPERADMIN') return;
    setLoading(true);
    try {
      const response = await axios.get(API_URL + '/api/machines', { params: { includeArchived: true } });
      setMachines(response.data?.machines || []);
      setError('');
    } catch (err) {
      setError(err.response?.data?.message || err.response?.data?.error || 'Machine archive list could not be loaded.');
    } finally { setLoading(false); }
  }, [currentUser]);

  useEffect(() => { load(); }, [load]);

  const archive = async (machine) => {
    const reason = window.prompt('Archive reason for "' + machine.name + '" (minimum 10 characters):');
    if (reason === null) return;
    if (reason.trim().length < 10) { setError('Archive reason must contain at least 10 characters.'); return; }
    setBusyId(machine.id); setError(''); setMessage('');
    try {
      await axios.post(API_URL + '/api/machines/' + machine.id + '/archive', { reason: reason.trim() });
      setMessage(machine.name + ' archived. Its history and linked records were preserved.');
      await load();
    } catch (err) {
      setError(err.response?.data?.message || err.response?.data?.error || 'Archive was blocked.');
    } finally { setBusyId(''); }
  };

  const restore = async (machine) => {
    if (!window.confirm('Restore "' + machine.name + '" to the normal Machine list?')) return;
    setBusyId(machine.id); setError(''); setMessage('');
    try {
      await axios.post(API_URL + '/api/machines/' + machine.id + '/restore');
      setMessage(machine.name + ' restored. Its existing history and mappings were retained.');
      await load();
    } catch (err) {
      setError(err.response?.data?.message || err.response?.data?.error || 'Restore failed.');
    } finally { setBusyId(''); }
  };

  if (currentUser?.role !== 'SUPERADMIN') return null;
  const archived = machines.filter(machine => machine.archivedAt);
  const active = machines.filter(machine => !machine.archivedAt);

  return (
    <section className="glass-card" style={{ padding: '1.25rem', marginBottom: '1.25rem' }}>
      <div className="flex justify-between items-center gap-3 mb-3">
        <div>
          <h3 className="font-bold">Machine Archive</h3>
          <p className="text-xs text-muted">Soft archive only. No Machine, printer, QR, job, or history records are deleted.</p>
        </div>
        <button type="button" onClick={load} disabled={loading} className="btn btn-secondary" aria-label="Refresh archive list">
          <RefreshCw size={16} />
        </button>
      </div>
      {error && <p role="alert" className="text-sm" style={{ color: 'var(--danger-600)', marginBottom: 8 }}>{error}</p>}
      {message && <p role="status" className="text-sm" style={{ color: 'var(--success-600)', marginBottom: 8 }}>{message}</p>}
      {loading ? <p className="text-sm text-muted">Loading Machines?</p> : (
        <>
          <div className="mb-4">
            <p className="text-sm font-semibold mb-2">Normal Machines ({active.length})</p>
            {active.length === 0 ? <p className="text-xs text-muted">No normal Machines.</p> : active.map(machine => (
              <div key={machine.id} className="flex justify-between items-center gap-3 py-2" style={{ borderTop: '1px solid var(--border-color)' }}>
                <div><p className="text-sm font-medium">{machine.name}</p><p className="text-xs text-muted">{machine.status} ? {machine.location || 'No location'}</p></div>
                <button type="button" className="btn btn-secondary" disabled={busyId === machine.id || machine.status === 'ACTIVE'} onClick={() => archive(machine)}>
                  <Archive size={14} /> Archive
                </button>
              </div>
            ))}
          </div>
          <div>
            <p className="text-sm font-semibold mb-2">Archived Machines ({archived.length})</p>
            {archived.length === 0 ? <p className="text-xs text-muted">No archived Machines.</p> : archived.map(machine => (
              <div key={machine.id} className="flex justify-between items-center gap-3 py-2" style={{ borderTop: '1px solid var(--border-color)' }}>
                <div><p className="text-sm font-medium">{machine.name}</p><p className="text-xs text-muted">{machine.archiveReason || 'No reason recorded'}</p></div>
                <button type="button" className="btn btn-secondary" disabled={busyId === machine.id} onClick={() => restore(machine)}>
                  <RotateCcw size={14} /> Restore
                </button>
              </div>
            ))}
          </div>
        </>
      )}
    </section>
  );
};
