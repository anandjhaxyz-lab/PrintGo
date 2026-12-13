import React, { useState } from 'react';
import { CheckCircle, Play, X, ShieldAlert } from 'lucide-react';

export const ReconciliationView = ({ 
  records, 
  onRunReconciliation, 
  onResolveDiscrepancy,
  onRecordCashReturnEvidence,
  isSuperadmin
}) => {
  const [selectedRecord, setSelectedRecord] = useState(null);
  const [resolutionNotes, setResolutionNotes] = useState('');
  const [isRunning, setIsRunning] = useState(false);
  const [dryRun, setDryRun] = useState(false);
  const [msg, setMsg] = useState('');
  const [cashEvidenceJob, setCashEvidenceJob] = useState(null);
  const [cashEvidenceForm, setCashEvidenceForm] = useState({
    confirmationShortId: '', cashReturned: false, returnedAt: '',
    operatorStatement: '', customerAcknowledgement: 'PENDING',
    acknowledgementMethod: '', evidenceReference: ''
  });
  const [isRecordingCashEvidence, setIsRecordingCashEvidence] = useState(false);
  const [cashEvidenceMessage, setCashEvidenceMessage] = useState('');

  const handleRun = async () => {
    setIsRunning(true);
    setMsg('');
    try {
      const res = await onRunReconciliation({ dryRun });
      setMsg(`Reconciliation scan finished. ${res.totalDiscrepancies} items evaluated.`);
      setTimeout(() => setMsg(''), 4000);
    } catch (e) {
      setMsg('Error: ' + (e.response?.data?.error || e.message));
    } finally {
      setIsRunning(false);
    }
  };

  const handleResolve = async (e) => {
    e.preventDefault();
    if (!resolutionNotes || resolutionNotes.trim().length < 5) {
      alert('A valid resolution note explaining the correction is required (minimum 5 characters)');
      return;
    }

    try {
      await onResolveDiscrepancy(selectedRecord.id, resolutionNotes.trim());
      setSelectedRecord(null);
      setResolutionNotes('');
    } catch (e) {
      alert('Failed to resolve: ' + (e.response?.data?.error || e.message));
    }
  };

  const openCashEvidence = (shortId) => {
    setCashEvidenceMessage('');
    setCashEvidenceJob(shortId);
    setCashEvidenceForm({
      confirmationShortId: '', cashReturned: false, returnedAt: '',
      operatorStatement: '', customerAcknowledgement: 'PENDING',
      acknowledgementMethod: '', evidenceReference: ''
    });
  };

  const handleRecordCashEvidence = async (e) => {
    e.preventDefault();
    if (!cashEvidenceJob || !cashEvidenceForm.cashReturned || !cashEvidenceForm.returnedAt ||
        cashEvidenceForm.operatorStatement.trim().length < 10 ||
        cashEvidenceForm.confirmationShortId.trim() !== cashEvidenceJob) return;
    setIsRecordingCashEvidence(true);
    setCashEvidenceMessage('');
    try {
      const payload = {
        ...cashEvidenceForm,
        returnedAt: new Date(cashEvidenceForm.returnedAt).toISOString(),
        operatorStatement: cashEvidenceForm.operatorStatement.trim()
      };
      await onRecordCashReturnEvidence(cashEvidenceJob, payload);
      setCashEvidenceMessage(`Evidence recorded for job ${cashEvidenceJob}. Financial settlement remains unchanged.`);
      setCashEvidenceJob(null);
    } catch (error) {
      setCashEvidenceMessage(error.response?.data?.error || error.message || 'Unable to record cash-return evidence.');
    } finally {
      setIsRecordingCashEvidence(false);
    }
  };

  return (
    <div>
      <div className="admin-filter-bar" style={{ justifyContent: 'space-between' }}>
        <div>
          <h3 style={{ margin: 0, fontSize: '1rem', fontWeight: 700 }}>Financial Discrepancy Ledger</h3>
          <p style={{ margin: 0, fontSize: '0.75rem', color: '#64748b' }}>
            Automated gateway cross-verification, missing credit notes, and orphan transaction detection.
          </p>
        </div>

        {isSuperadmin && (
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: '4px', fontSize: '0.8125rem', color: '#475569', cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={dryRun}
                onChange={(e) => setDryRun(e.target.checked)}
              />
              Dry Run Only
            </label>
            <button
              onClick={handleRun}
              disabled={isRunning}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '0.375rem',
                padding: '0.5rem 1rem',
                background: '#4f46e5',
                color: '#ffffff',
                border: 'none',
                borderRadius: '8px',
                fontWeight: 600,
                fontSize: '0.8125rem',
                cursor: 'pointer'
              }}
            >
              <Play size={14} className={isRunning ? 'animate-spin' : ''} />
              {isRunning ? 'Scanning Ledger...' : 'Run Reconciliation Engine'}
            </button>
          </div>
        )}
      </div>

      {msg && (
        <div style={{ padding: '0.75rem', borderRadius: '8px', marginBottom: '1rem', fontSize: '0.8125rem', background: msg.startsWith('Error') ? '#fee2e2' : '#eff6ff', color: msg.startsWith('Error') ? '#991b1b' : '#1d4ed8' }}>
          {msg}
        </div>
      )}

      {isSuperadmin && (
        <section style={{ marginBottom: '1.25rem', padding: '1rem', border: '1px solid #f59e0b', borderRadius: '10px', background: '#fffbeb' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', marginBottom: '0.5rem' }}>
            <ShieldAlert size={18} color="#b45309" />
            <strong style={{ color: '#92400e' }}>Historical Cash Return Verification — Operator Evidence</strong>
          </div>
          <p style={{ margin: '0 0 0.75rem', fontSize: '0.8rem', color: '#78350f' }}>
            Two reviewed failed cash-at-counter jobs of ₹2 each. Record the operator's historical statement and any customer acknowledgement proof separately. This does not issue a refund or mark the financial record settled.
          </p>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.75rem' }}>
            {['0be4d0bd', '2b420d8d'].map(shortId => (
              <div key={shortId} style={{ background: '#fff', border: '1px solid #fcd34d', borderRadius: '8px', padding: '0.75rem', minWidth: '220px' }}>
                <div style={{ fontFamily: 'monospace', fontWeight: 700, color: '#1e293b' }}>Job #{shortId}</div>
                <div style={{ fontSize: '0.8rem', color: '#64748b', margin: '0.25rem 0 0.6rem' }}>₹2.00 · Cash at Counter · Failed</div>
                <button type="button" onClick={() => openCashEvidence(shortId)} style={{ background: '#92400e', color: '#fff', border: 0, borderRadius: '6px', padding: '0.45rem 0.7rem', fontWeight: 600, cursor: 'pointer' }}>
                  Record Evidence
                </button>
              </div>
            ))}
          </div>
          {cashEvidenceMessage && <p role="status" style={{ margin: '0.75rem 0 0', fontSize: '0.8rem', color: '#92400e' }}>{cashEvidenceMessage}</p>}
        </section>
      )}

      <div className="admin-table-container">
        <table className="admin-table">
          <thead>
            <tr>
              <th>Record ID</th>
              <th>Discrepancy Type</th>
              <th>Status</th>
              <th>Payment ID</th>
              <th>Details</th>
              <th>Resolved</th>
              <th>Action</th>
            </tr>
          </thead>
          <tbody>
            {!records || records.length === 0 ? (
              <tr>
                <td colSpan={7} style={{ textAlign: 'center', padding: '3rem', color: '#10b981' }}>
                  <CheckCircle size={32} style={{ margin: '0 auto 0.5rem', opacity: 0.8 }} />
                  <div>No open discrepancies found. The financial ledger is reconciled.</div>
                </td>
              </tr>
            ) : (
              records.map(rec => (
                <tr key={rec.id}>
                  <td>
                    <span style={{ fontFamily: 'monospace', fontSize: '0.75rem', color: '#475569' }}>
                      {rec.id.slice(0, 8)}...
                    </span>
                  </td>
                  <td>
                    <span style={{ fontWeight: 600, color: '#dc2626', fontSize: '0.8125rem' }}>
                      {rec.discrepancyType || 'ANOMALY'}
                    </span>
                  </td>
                  <td>
                    <span style={{
                      padding: '2px 8px',
                      borderRadius: '9999px',
                      fontSize: '0.6875rem',
                      fontWeight: 600,
                      background: rec.resolved ? '#ecfdf5' : '#fef2f2',
                      color: rec.resolved ? '#059669' : '#dc2626'
                    }}>
                      {rec.status}
                    </span>
                  </td>
                  <td>
                    <span style={{ fontFamily: 'monospace', fontSize: '0.75rem', color: '#64748b' }}>
                      {rec.paymentId ? `${rec.paymentId.slice(0, 8)}...` : 'N/A'}
                    </span>
                  </td>
                  <td style={{ fontSize: '0.75rem', color: '#475569', maxWidth: 250, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={rec.details}>
                    {rec.details || 'Gateway ledger mismatch'}
                  </td>
                  <td>
                    <span style={{ fontSize: '0.75rem', color: rec.resolved ? '#059669' : '#d97706', fontWeight: 600 }}>
                      {rec.resolved ? 'RESOLVED' : 'OPEN'}
                    </span>
                  </td>
                  <td>
                    {!rec.resolved && isSuperadmin ? (
                      <button
                        onClick={() => setSelectedRecord(rec)}
                        style={{
                          background: '#f1f5f9',
                          border: '1px solid #cbd5e1',
                          borderRadius: '6px',
                          padding: '4px 8px',
                          fontSize: '0.75rem',
                          fontWeight: 500,
                          cursor: 'pointer'
                        }}
                      >
                        Resolve
                      </button>
                    ) : (
                      <span style={{ fontSize: '0.75rem', color: '#94a3b8' }}>—</span>
                    )}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {/* Historical cash-return evidence capture: append-only audit; no settlement mutation. */}
      {cashEvidenceJob && (
        <div className="admin-modal-backdrop" onClick={() => !isRecordingCashEvidence && setCashEvidenceJob(null)}>
          <div className="admin-modal-card" style={{ maxWidth: '560px' }} onClick={(e) => e.stopPropagation()}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1rem' }}>
              <h3 style={{ margin: 0, fontSize: '1.05rem' }}>Record Cash Return Evidence — #{cashEvidenceJob}</h3>
              <button type="button" disabled={isRecordingCashEvidence} onClick={() => setCashEvidenceJob(null)} style={{ background: 'transparent', border: 0, cursor: 'pointer' }}><X size={18} /></button>
            </div>
            <p style={{ fontSize: '0.8rem', color: '#64748b', marginTop: 0 }}>
              Enter the original return time from the operator's evidence, not today's time. Mark customer acknowledgement as confirmed only when a supporting reference is available.
            </p>
            <form onSubmit={handleRecordCashEvidence} style={{ display: 'grid', gap: '0.75rem' }}>
              <label style={{ display: 'grid', gap: '4px', fontSize: '0.8rem', fontWeight: 600 }}>
                Type the exact job ID to confirm *
                <input className="admin-input" value={cashEvidenceForm.confirmationShortId} onChange={(e) => setCashEvidenceForm(prev => ({ ...prev, confirmationShortId: e.target.value }))} required />
              </label>
              <label style={{ display: 'flex', gap: '8px', alignItems: 'center', fontSize: '0.82rem' }}>
                <input type="checkbox" checked={cashEvidenceForm.cashReturned} onChange={(e) => setCashEvidenceForm(prev => ({ ...prev, cashReturned: e.target.checked }))} required />
                Operator explicitly confirms ₹2 physical cash was returned to the customer *
              </label>
              <label style={{ display: 'grid', gap: '4px', fontSize: '0.8rem', fontWeight: 600 }}>
                Original cash-return date and time *
                <input className="admin-input" type="datetime-local" value={cashEvidenceForm.returnedAt} onChange={(e) => setCashEvidenceForm(prev => ({ ...prev, returnedAt: e.target.value }))} required />
              </label>
              <label style={{ display: 'grid', gap: '4px', fontSize: '0.8rem', fontWeight: 600 }}>
                Operator statement *
                <textarea className="admin-input" rows={3} minLength={10} maxLength={500} value={cashEvidenceForm.operatorStatement} onChange={(e) => setCashEvidenceForm(prev => ({ ...prev, operatorStatement: e.target.value }))} placeholder="Who handed over the cash, when, and what was confirmed?" required />
              </label>
              <label style={{ display: 'grid', gap: '4px', fontSize: '0.8rem', fontWeight: 600 }}>
                Customer acknowledgement status *
                <select className="admin-input" value={cashEvidenceForm.customerAcknowledgement} onChange={(e) => setCashEvidenceForm(prev => ({ ...prev, customerAcknowledgement: e.target.value, acknowledgementMethod: '', evidenceReference: '' }))}>
                  <option value="PENDING">Pending / not yet verified</option>
                  <option value="CONFIRMED">Confirmed with supporting evidence</option>
                  <option value="NOT_AVAILABLE">No customer acknowledgement available</option>
                </select>
              </label>
              {cashEvidenceForm.customerAcknowledgement === 'CONFIRMED' && (
                <>
                  <label style={{ display: 'grid', gap: '4px', fontSize: '0.8rem', fontWeight: 600 }}>
                    Acknowledgement method *
                    <select className="admin-input" value={cashEvidenceForm.acknowledgementMethod} onChange={(e) => setCashEvidenceForm(prev => ({ ...prev, acknowledgementMethod: e.target.value }))} required>
                      <option value="">Select method</option>
                      <option value="IN_PERSON">In person</option>
                      <option value="SIGNED_RECEIPT">Signed receipt</option>
                      <option value="SMS">SMS</option>
                      <option value="EMAIL">Email</option>
                      <option value="OTHER">Other</option>
                    </select>
                  </label>
                  <label style={{ display: 'grid', gap: '4px', fontSize: '0.8rem', fontWeight: 600 }}>
                    Evidence reference (receipt / message / record ID) *
                    <input className="admin-input" minLength={3} maxLength={500} value={cashEvidenceForm.evidenceReference} onChange={(e) => setCashEvidenceForm(prev => ({ ...prev, evidenceReference: e.target.value }))} required />
                  </label>
                </>
              )}
              {cashEvidenceMessage && <p role="alert" style={{ color: '#b91c1c', fontSize: '0.8rem', margin: 0 }}>{cashEvidenceMessage}</p>}
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem' }}>
                <button type="button" className="btn" disabled={isRecordingCashEvidence} onClick={() => setCashEvidenceJob(null)}>Cancel</button>
                <button type="submit" disabled={isRecordingCashEvidence || cashEvidenceForm.confirmationShortId.trim() !== cashEvidenceJob || !cashEvidenceForm.cashReturned || !cashEvidenceForm.returnedAt || cashEvidenceForm.operatorStatement.trim().length < 10 || (cashEvidenceForm.customerAcknowledgement === 'CONFIRMED' && (!cashEvidenceForm.acknowledgementMethod || cashEvidenceForm.evidenceReference.trim().length < 3))} style={{ background: '#92400e', color: '#fff', border: 0, borderRadius: '6px', padding: '0.5rem 0.9rem', fontWeight: 600, cursor: 'pointer' }}>
                  {isRecordingCashEvidence ? 'Recording…' : 'Record Audit Evidence'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Resolution Modal */}
      {selectedRecord && (
        <div className="admin-modal-backdrop" onClick={() => setSelectedRecord(null)}>
          <div className="admin-modal-card" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '1rem', borderBottom: '1px solid #e2e8f0', paddingBottom: '0.75rem' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                <CheckCircle size={20} color="#059669" />
                <h3 style={{ margin: 0, fontSize: '1.125rem', fontWeight: 700 }}>Resolve Ledger Discrepancy</h3>
              </div>
              <button onClick={() => setSelectedRecord(null)} style={{ background: 'transparent', border: 'none', cursor: 'pointer', color: '#64748b' }}>
                <X size={20} />
              </button>
            </div>

            <div style={{ background: '#f8fafc', padding: '0.75rem', borderRadius: '8px', marginBottom: '1rem', fontSize: '0.8125rem' }}>
              <div><strong>Discrepancy Type:</strong> {selectedRecord.discrepancyType}</div>
              <div><strong>Status:</strong> {selectedRecord.status}</div>
              <div><strong>Details:</strong> {selectedRecord.details}</div>
            </div>

            <form onSubmit={handleResolve}>
              <div style={{ marginBottom: '1rem' }}>
                <label style={{ display: 'block', fontSize: '0.8125rem', fontWeight: 600, color: '#334155', marginBottom: '4px' }}>
                  Resolution Notes * (Minimum 5 characters)
                </label>
                <textarea
                  className="admin-input"
                  style={{ width: '100%', minHeight: 80 }}
                  placeholder="Explain the audit verification or correction applied..."
                  value={resolutionNotes}
                  onChange={(e) => setResolutionNotes(e.target.value)}
                  required
                />
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem' }}>
                <button type="button" className="btn" onClick={() => setSelectedRecord(null)} style={{ fontSize: '0.8125rem' }}>
                  Cancel
                </button>
                <button
                  type="submit"
                  style={{
                    padding: '0.5rem 1rem',
                    background: '#059669',
                    color: '#ffffff',
                    border: 'none',
                    borderRadius: '6px',
                    fontWeight: 600,
                    fontSize: '0.8125rem',
                    cursor: 'pointer'
                  }}
                >
                  Confirm & Resolve Discrepancy
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
