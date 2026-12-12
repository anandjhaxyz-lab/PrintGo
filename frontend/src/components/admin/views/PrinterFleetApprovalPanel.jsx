import React, { useCallback, useEffect, useRef, useState } from 'react';
import axios from 'axios';
import { QRCodeSVG } from 'qrcode.react';
import { Printer, RefreshCw, CheckCircle2, AlertCircle, Clock, QrCode, Copy, X, ChevronDown } from 'lucide-react';
import { getApiUrl } from '../../../utils/apiConfig';

const API_URL = getApiUrl();
const PRINTER_TELEMETRY_FRESHNESS_MS = 90_000;
const PRINTER_TELEMETRY_CLOCK_SKEW_MS = 30_000;

const PrinterDeviceHealthStatus = ({ device, liveStatus, nowMs }) => {
  const storedTimestamp = Date.parse(device.lastTelemetryAt || '');
  const liveTimestamp = Date.parse(liveStatus?.lastTelemetryAt || '');
  const useLiveStatus = Number.isFinite(liveTimestamp) &&
    (!Number.isFinite(storedTimestamp) || liveTimestamp >= storedTimestamp);
  const lastTelemetryAt = useLiveStatus ? liveStatus.lastTelemetryAt : device.lastTelemetryAt;
  const lastTelemetryTimestamp = Date.parse(lastTelemetryAt || '');
  const hasTelemetryTimestamp = Number.isFinite(lastTelemetryTimestamp);
  const telemetryAgeMs = hasTelemetryTimestamp ? nowMs - lastTelemetryTimestamp : Number.POSITIVE_INFINITY;
  const clockIsAhead = hasTelemetryTimestamp && telemetryAgeMs < -PRINTER_TELEMETRY_CLOCK_SKEW_MS;
  const telemetryIsFresh = hasTelemetryTimestamp && !clockIsAhead && telemetryAgeMs <= PRINTER_TELEMETRY_FRESHNESS_MS;
  const healthStatus = telemetryIsFresh
    ? ((useLiveStatus && liveStatus?.healthStatus) || device.healthStatus || 'UNKNOWN')
    : (hasTelemetryTimestamp ? 'STALE' : 'UNKNOWN');
  const warningMessage = telemetryIsFresh && useLiveStatus && liveStatus?.isWarning === true && liveStatus?.isError === false
    ? (liveStatus.warningMessage || '')
    : '';
  const errorMessage = telemetryIsFresh && useLiveStatus && liveStatus?.isError === true
    ? (liveStatus.errorMessage || '')
    : '';
  const healthColor = healthStatus === 'ONLINE' ? '#166534' : ['UNKNOWN', 'STALE'].includes(healthStatus) ? '#64748b' : '#991b1b';
  const formattedTelemetryAt = hasTelemetryTimestamp ? new Date(lastTelemetryTimestamp).toLocaleString() : 'Never received';

  return (
    <div style={{ marginTop: '0.55rem', padding: '7px 8px', borderRadius: '7px', background: '#f8fafc', fontSize: '0.7rem', lineHeight: 1.5 }}>
      <div style={{ color: healthColor }}><strong>Hardware health:</strong> {String(healthStatus).replace(/_/g, ' ')}</div>
      {warningMessage ? (
        <div role="status" style={{ marginTop: '3px', color: '#92400e', background: '#fffbeb', borderRadius: '5px', padding: '4px 6px' }}>
          Warning: {warningMessage}. Printing remains available.
        </div>
      ) : null}
      {errorMessage ? (
        <div role="alert" style={{ marginTop: '3px', color: '#991b1b' }}>{errorMessage}</div>
      ) : null}
      {!telemetryIsFresh ? (
        <div role="status" style={{ marginTop: '3px', color: '#475569' }}>
          {clockIsAhead
            ? 'Telemetry timestamp is ahead of this device clock. Current printer state cannot be confirmed.'
            : hasTelemetryTimestamp
              ? 'No recent telemetry for more than 90 seconds. Current printer state cannot be confirmed.'
              : 'No telemetry timestamp received. Current printer state cannot be confirmed.'}
        </div>
      ) : null}
      <div style={{ color: '#64748b', marginTop: '2px' }}>Last telemetry: {formattedTelemetryAt}</div>
    </div>
  );
};

export const PrinterFleetApprovalPanel = ({ currentUser, printerDeviceStatuses = {}, refreshKey = 0, onDevicesLoaded }) => {
  const [discoveries, setDiscoveries] = useState([]);
  const [devices, setDevices] = useState([]);
  const [showPendingDiscoveries, setShowPendingDiscoveries] = useState(false);
  const [showDisabledDevices, setShowDisabledDevices] = useState(false);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState(null);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const [qrPreview, setQrPreview] = useState(null);
  const [telemetryClockMs, setTelemetryClockMs] = useState(() => Date.now());
  const isMountedRef = useRef(true);
  const fleetRequestSeqRef = useRef(0);
  const inFlightFleetRef = useRef(null);
  const inFlightFleetSeqRef = useRef(0);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const canApprove = ['SUPERADMIN', 'FRANCHISEE'].includes(currentUser?.role);
  const disabledDevices = devices.filter((device) => device?.status === 'DISABLED');
  const visibleDevices = showDisabledDevices
    ? devices
    : devices.filter((device) => device?.status !== 'DISABLED');

  const loadFleet = useCallback(async (options = {}) => {
    const force = options?.force === true;
    if (!force && inFlightFleetRef.current) {
      return inFlightFleetRef.current;
    }

    const requestSeq = ++fleetRequestSeqRef.current;
    setLoading(true);
    setError('');

    const requestPromise = (async () => {
      try {
        const [discoveryResponse, deviceResponse] = await Promise.all([
          axios.get(`${API_URL}/api/admin/printer-discoveries`, { params: { limit: 100 } }),
          axios.get(`${API_URL}/api/admin/printer-devices`, { params: { limit: 100 } })
        ]);
        if (!isMountedRef.current || requestSeq !== fleetRequestSeqRef.current) {
          return;
        }
        setDiscoveries(discoveryResponse?.data?.data?.discoveries || []);
        const loadedDevices = deviceResponse?.data?.data?.devices || [];
        setDevices(loadedDevices);
        if (typeof onDevicesLoaded === 'function') {
          onDevicesLoaded(loadedDevices);
        }
      } catch (loadError) {
        if (isMountedRef.current && requestSeq === fleetRequestSeqRef.current) {
          setError(loadError.response?.data?.error || loadError.message || 'Could not load printer fleet information.');
        }
      } finally {
        if (inFlightFleetSeqRef.current === requestSeq) {
          inFlightFleetRef.current = null;
        }
        if (isMountedRef.current && requestSeq === fleetRequestSeqRef.current) {
          setLoading(false);
        }
      }
    })();

    inFlightFleetRef.current = requestPromise;
    inFlightFleetSeqRef.current = requestSeq;
    return requestPromise;
  }, [onDevicesLoaded]);

  useEffect(() => {
    loadFleet();
  }, [loadFleet, refreshKey]);

  useEffect(() => {
    if (discoveries.length > 0) setShowPendingDiscoveries(true);
  }, [discoveries.length]);

  useEffect(() => {
    const clockInterval = setInterval(() => setTelemetryClockMs(Date.now()), 15_000);
    return () => clearInterval(clockInterval);
  }, []);

  const approve = async (discovery) => {
    if (!canApprove || busyId) return;
    const displayName = window.prompt(
      'Choose a customer-facing printer name. The exact Windows queue remains unchanged.',
      discovery.windowsPrinterName
    );
    if (displayName === null) return;
    if (!displayName.trim()) {
      setError('Printer display name cannot be empty.');
      return;
    }

    const machineName = discovery.machine?.name || 'this Machine';
    const confirmed = window.confirm(
      `Approve the exact Windows queue "${discovery.windowsPrinterName}" on "${machineName}"? This registers the device but does not start a print.`
    );
    if (!confirmed) return;

    setBusyId(discovery.id);
    setError('');
    setSuccess('');
    try {
      const response = await axios.post(
        `${API_URL}/api/admin/printer-discoveries/${discovery.id}/approve`,
        { displayName: displayName.trim(), isDefault: false }
      );
      const registeredName = response.data?.data?.device?.displayName || displayName.trim();
      setSuccess(`${registeredName} approved and registered. You can now create its permanent customer QR.`);
      await loadFleet({ force: true });
    } catch (approveError) {
      setError(approveError.response?.data?.error || approveError.message || 'Printer approval failed.');
    } finally {
      setBusyId(null);
    }
  };

  const createDeviceQr = async (device) => {
    if (!canApprove || busyId) return;
    const label = window.prompt('QR placement label (for example: Counter 1)', device.displayName);
    if (label === null) return;
    if (!label.trim()) {
      setError('QR label cannot be empty.');
      return;
    }
    const confirmed = window.confirm(
      `Create a permanent customer QR for "${device.displayName}" on "${device.machine?.name || 'this Machine'}"? Scans will create sessions bound to this exact physical printer.`
    );
    if (!confirmed) return;

    setBusyId(device.id);
    setError('');
    setSuccess('');
    try {
      const response = await axios.post(
        `${API_URL}/api/admin/printer-devices/${device.id}/qr`,
        { label: label.trim() }
      );
      const qr = response.data?.data?.qr;
      if (!qr?.targetUrl) throw new Error('QR was created but the public target URL was not returned.');
      setQrPreview({ qr, device });
      setSuccess(`Permanent customer QR created for ${device.displayName}.`);
      await loadFleet({ force: true });
    } catch (createError) {
      setError(createError.response?.data?.error || createError.message || 'Device QR creation failed.');
    } finally {
      setBusyId(null);
    }
  };

  const disableDevice = async (device) => {
    if (!canApprove || busyId) return;
    const reason = window.prompt(
      'Reason for disabling this physical printer (minimum 10 characters):'
    );
    if (reason === null) return;
    if (reason.trim().length < 10) {
      setError('Please enter a reason with at least 10 characters.');
      return;
    }
    const confirmed = window.confirm(
      `Disable "${device.displayName}" on "${device.machine?.name || 'this Machine'}"? New print jobs for this device will be blocked.`
    );
    if (!confirmed) return;

    setBusyId(device.id);
    setError('');
    setSuccess('');
    try {
      await axios.post(
        `${API_URL}/api/admin/printer-devices/${device.id}/disable`,
        { reason: reason.trim() }
      );
      setSuccess(`${device.displayName} is now disabled. Its permanent QR remains assigned, but new print jobs are blocked.`);
      await loadFleet({ force: true });
    } catch (disableError) {
      setError(disableError.response?.data?.error || disableError.message || 'Printer disable failed.');
    } finally {
      setBusyId(null);
    }
  };

  const enableDevice = async (device) => {
    if (!canApprove || busyId) return;
    const reason = window.prompt('Reason for re-enabling this printer (minimum 10 characters):');
    if (reason === null) return;
    if (reason.trim().length < 10) {
      setError('Please enter a reason with at least 10 characters.');
      return;
    }
    const confirmed = window.confirm(
      `Re-enable "${device.displayName}"? The backend will verify that its exact Windows queue was recently rediscovered on this Machine.`
    );
    if (!confirmed) return;

    setBusyId(device.id);
    setError('');
    setSuccess('');
    try {
      await axios.post(
        `${API_URL}/api/admin/printer-devices/${device.id}/enable`,
        { reason: reason.trim() }
      );
      setSuccess(`${device.displayName} is active again. Its existing permanent QR and device identity are unchanged.`);
      await loadFleet({ force: true });
    } catch (enableError) {
      setError(enableError.response?.data?.error || enableError.message || 'Printer re-enable failed.');
    } finally {
      setBusyId(null);
    }
  };

  const remapDevice = async (device) => {
    if (!canApprove || busyId) return;
    const candidates = discoveries.filter((item) =>
      item.machineId === device.machineId &&
      item.reviewStatus === 'DISCOVERED'
    );
    if (candidates.length === 0) {
      setError('No unassigned Windows queue was recently discovered on this same Machine. Refresh the Agent inventory first.');
      return;
    }

    const choices = candidates
      .map((item, index) => `${index + 1}. ${item.windowsPrinterName}`)
      .join('\n');
    const selection = window.prompt(
      `Choose the newly discovered Windows queue for "${device.displayName}" by number:\n${choices}`
    );
    if (selection === null) return;
    const selectedIndex = Number(selection) - 1;
    if (!Number.isInteger(selectedIndex) || selectedIndex < 0 || selectedIndex >= candidates.length) {
      setError('Invalid queue selection. Enter one of the listed numbers.');
      return;
    }

    const target = candidates[selectedIndex];
    const reason = window.prompt('Reason for remapping this printer (minimum 10 characters):');
    if (reason === null) return;
    if (reason.trim().length < 10) {
      setError('Please enter a reason with at least 10 characters.');
      return;
    }
    const confirmed = window.confirm(
      `Remap "${device.displayName}" from "${device.windowsPrinterName}" to "${target.windowsPrinterName}"? The device's current ACTIVE/DISABLED state and permanent QR identity will be preserved.`
    );
    if (!confirmed) return;

    setBusyId(device.id);
    setError('');
    setSuccess('');
    try {
      await axios.post(
        `${API_URL}/api/admin/printer-devices/${device.id}/remap`,
        { discoveryId: target.id, reason: reason.trim() }
      );
      setSuccess(`${device.displayName} now maps to ${target.windowsPrinterName}. Its physical device ID and permanent QR are unchanged.`);
      await loadFleet({ force: true });
    } catch (remapError) {
      setError(remapError.response?.data?.error || remapError.message || 'Printer remapping failed.');
    } finally {
      setBusyId(null);
    }
  };

  const showDeviceQr = (device) => {
    if (!device.activeQr?.targetUrl) return;
    setQrPreview({
      qr: device.activeQr,
      device
    });
  };

  const copyQrUrl = async () => {
    if (!qrPreview?.qr?.targetUrl) return;
    try {
      await navigator.clipboard.writeText(qrPreview.qr.targetUrl);
      setSuccess('Customer QR URL copied to clipboard.');
    } catch {
      setError('Clipboard permission was unavailable. Copy the URL from the QR preview manually.');
    }
  };

  return (
    <section
      className="admin-kpi-card"
      style={{
        marginBottom: '1.25rem',
        border: '1px solid #cbd5e1',
        borderRadius: '12px',
        padding: '1rem 1.125rem',
        background: '#fff'
      }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '1rem', flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.65rem' }}>
          <div style={{ background: '#eff6ff', padding: '8px', borderRadius: '9px' }}>
            <Printer size={20} color="#1d4ed8" />
          </div>
          <div>
            <h3 style={{ margin: 0, fontSize: '0.95rem', color: '#0f172a' }}>Physical Printer Registry</h3>
            <p style={{ margin: '3px 0 0', fontSize: '0.75rem', color: '#64748b' }}>
              A Machine is the Windows PC running the Agent. Each physical Windows printer queue must be approved separately before its own permanent QR can be issued.
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={() => loadFleet()}
          disabled={loading}
          title="Refresh only discovered Windows queues and registered physical printers"
          style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', padding: '7px 11px', borderRadius: '8px', border: '1px solid #cbd5e1', background: '#fff', cursor: loading ? 'wait' : 'pointer' }}
        >
          <RefreshCw size={14} className={loading ? 'animate-spin' : ''} /> Refresh Devices
        </button>
      </div>

      {error && (
        <div role="alert" style={{ marginTop: '0.8rem', padding: '0.65rem 0.8rem', background: '#fef2f2', borderRadius: '8px', color: '#991b1b', fontSize: '0.8rem', display: 'flex', gap: '0.5rem' }}>
          <AlertCircle size={15} /> {error}
        </div>
      )}
      {success && (
        <div role="status" style={{ marginTop: '0.8rem', padding: '0.65rem 0.8rem', background: '#ecfdf5', borderRadius: '8px', color: '#065f46', fontSize: '0.8rem', display: 'flex', gap: '0.5rem' }}>
          <CheckCircle2 size={15} /> {success}
        </div>
      )}

      <div style={{ marginTop: '1.1rem' }}>
        <button
          type="button"
          aria-expanded={showPendingDiscoveries}
          aria-controls="pending-windows-queue-list"
          onClick={() => setShowPendingDiscoveries((expanded) => !expanded)}
          style={{
            width: '100%',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '0.75rem',
            padding: '0.55rem 0',
            border: 0,
            background: 'transparent',
            color: '#0f172a',
            textAlign: 'left',
            cursor: 'pointer'
          }}
        >
          <span style={{ display: 'flex', alignItems: 'center', gap: '0.55rem', fontSize: '0.82rem', fontWeight: 700 }}>
            Pending Windows queue approvals
            <span style={{ padding: '2px 7px', borderRadius: '999px', background: discoveries.length ? '#f1f5f9' : '#ecfdf5', color: discoveries.length ? '#475569' : '#047857', fontSize: '0.7rem' }}>
              {discoveries.length}
            </span>
          </span>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem', color: '#475569', fontSize: '0.72rem', fontWeight: 600, whiteSpace: 'nowrap' }}>
            {showPendingDiscoveries ? 'Hide list' : 'Show list'}
            <ChevronDown size={15} style={{ transform: showPendingDiscoveries ? 'rotate(180deg)' : 'rotate(0deg)', transition: 'transform 150ms ease' }} />
          </span>
        </button>
        {showPendingDiscoveries && (
          <div id="pending-windows-queue-list" style={{ marginTop: '0.45rem' }}>
            {loading && discoveries.length === 0 ? (
              <p style={{ color: '#64748b', fontSize: '0.8rem' }}>Loading Agent discovery inventory…</p>
            ) : discoveries.length === 0 ? (
              <p style={{ color: '#64748b', fontSize: '0.78rem' }}>No pending discoveries. The Windows Agent must connect and report its installed printer queues first.</p>
            ) : (
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: '0.75rem' }}>
                {discoveries.map((item) => (
                  <article key={item.id} style={{ border: '1px solid #e2e8f0', borderRadius: '10px', padding: '0.85rem', minWidth: 0 }}>
                    <div style={{ fontWeight: 700, color: '#0f172a', fontSize: '0.85rem' }}>{item.machine?.name || 'Unknown Machine'}</div>
                    <div style={{ color: '#64748b', fontSize: '0.7rem', marginTop: '2px' }}>{item.machine?.location || 'Location not set'}</div>
                    <div style={{ marginTop: '0.65rem', fontSize: '0.8rem', color: '#1e293b', overflowWrap: 'anywhere' }}>
                      <strong>Exact Windows queue:</strong> {item.windowsPrinterName}
                    </div>
                    <div style={{ marginTop: '0.35rem', fontSize: '0.72rem', color: '#64748b', lineHeight: 1.55 }}>
                      <div>Driver: {item.driverName || 'Not reported'}</div>
                      <div>Port: {item.portName || 'Not reported'}</div>
                      <div>Connection: {item.connectionType || 'Unknown'}{item.isDefault ? ' · Windows default' : ''}</div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '4px', marginTop: '4px' }}>
                        <Clock size={12} /> Last seen: {item.lastSeenAt ? new Date(item.lastSeenAt).toLocaleString() : 'Unknown'}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => approve(item)}
                      disabled={!canApprove || busyId !== null}
                      style={{
                        marginTop: '0.8rem', width: '100%', padding: '8px 10px', borderRadius: '8px',
                        border: '1px solid #1d4ed8', background: canApprove ? '#1d4ed8' : '#94a3b8',
                        color: '#fff', fontSize: '0.75rem', fontWeight: 700,
                        cursor: canApprove && busyId === null ? 'pointer' : 'not-allowed'
                      }}
                    >
                      {busyId === item.id ? 'Approving…' : 'Approve & Register Printer'}
                    </button>
                  </article>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      <div style={{ marginTop: '1.25rem', paddingTop: '1rem', borderTop: '1px solid #e2e8f0' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap', marginBottom: '0.55rem' }}>
          <h4 style={{ margin: 0, fontSize: '0.82rem', color: '#0f172a' }}>Registered physical printers ({visibleDevices.length})</h4>
          {disabledDevices.length > 0 && (
            <button
              type="button"
              aria-expanded={showDisabledDevices}
              onClick={() => setShowDisabledDevices((visible) => !visible)}
              style={{ border: '1px solid #cbd5e1', background: '#fff', color: '#475569', borderRadius: '8px', padding: '6px 9px', fontSize: '0.7rem', fontWeight: 700, cursor: 'pointer' }}
            >
              {showDisabledDevices ? 'Hide disabled' : 'Show disabled (' + disabledDevices.length + ')'}
            </button>
          )}
        </div>
        {visibleDevices.length === 0 ? (
          <p style={{ color: '#64748b', fontSize: '0.78rem' }}>{disabledDevices.length > 0 ? 'All registered printers are disabled. Show disabled printers to review or re-enable them.' : 'Approved printers will appear here. Each one can have its own permanent customer QR.'}</p>
        ) : (
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: '0.75rem' }}>
            {visibleDevices.map((device) => (
              <article key={device.id} style={{ border: device.status === 'DISABLED' ? '1px solid #cbd5e1' : '1px solid #dbeafe', borderRadius: '10px', padding: '0.85rem', minWidth: 0, background: device.status === 'DISABLED' ? '#f8fafc' : '#fff' }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
                  <strong style={{ color: '#0f172a', fontSize: '0.85rem' }}>{device.displayName}</strong>
                  <span style={{
                    fontSize: '0.65rem',
                    background: device.status === 'ACTIVE' ? '#dcfce7' : '#fee2e2',
                    color: device.status === 'ACTIVE' ? '#166534' : '#991b1b',
                    borderRadius: '999px',
                    padding: '3px 7px'
                  }}>{device.status || 'UNKNOWN'}</span>
                </div>
                <div style={{ color: '#64748b', fontSize: '0.7rem', marginTop: '3px' }}>{device.machine?.name || 'Unknown Machine'} · {device.machine?.location || 'Location not set'}</div>
                <div style={{ marginTop: '0.55rem', fontSize: '0.75rem', overflowWrap: 'anywhere' }}>
                  <strong>Windows queue:</strong> {device.windowsPrinterName}
                </div>
                <div style={{ marginTop: '0.35rem', fontSize: '0.7rem', color: '#64748b' }}>
                  {device.connectionType || 'Unknown connection'} · {device.portName || 'Port not reported'}
                </div>
                <PrinterDeviceHealthStatus device={device} liveStatus={printerDeviceStatuses[device.id]} nowMs={telemetryClockMs} />
                {device.dispatchLease && (
                  <div style={{ marginTop: '0.55rem', padding: '7px 8px', borderRadius: '7px', background: '#fff7ed', color: '#9a3412', fontSize: '0.68rem', lineHeight: 1.45 }}>
                    Dispatch in progress: {device.dispatchLease.jobShortId}. Disable/remap is locked while the Agent submits this job.
                  </div>
                )}
                {device.status === 'DISABLED' && (
                  <div style={{ marginTop: '0.55rem', padding: '7px 8px', borderRadius: '7px', background: '#fef2f2', color: '#991b1b', fontSize: '0.68rem' }}>
                    Disabled. New print jobs are blocked for this printer.
                  </div>
                )}
                {!device.deviceQrEnabled ? (
                  <div style={{ marginTop: '0.75rem', padding: '8px 9px', borderRadius: '8px', background: '#fffbeb', color: '#92400e', fontSize: '0.7rem', lineHeight: 1.45 }}>
                    Device QR activation is locked until per-printer Agent dispatch is released. This prevents a scan from reaching the legacy single-printer route.
                  </div>
                ) : device.activeQr ? (
                  <button
                    type="button"
                    onClick={() => showDeviceQr(device)}
                    style={{ marginTop: '0.75rem', width: '100%', padding: '8px 10px', border: '1px solid #059669', borderRadius: '8px', background: '#ecfdf5', color: '#065f46', fontWeight: 700, fontSize: '0.75rem', cursor: 'pointer', display: 'flex', justifyContent: 'center', alignItems: 'center', gap: '6px' }}
                  >
                    <QrCode size={14} /> View permanent QR
                  </button>
                ) : device.status !== 'ACTIVE' ? (
                  <div style={{ marginTop: '0.75rem', padding: '8px 9px', borderRadius: '8px', background: '#fef2f2', color: '#991b1b', fontSize: '0.7rem' }}>
                    QR creation is unavailable while this printer is not ACTIVE.
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => createDeviceQr(device)}
                    disabled={!canApprove || busyId !== null}
                    style={{ marginTop: '0.75rem', width: '100%', padding: '8px 10px', border: '1px solid #1d4ed8', borderRadius: '8px', background: canApprove ? '#1d4ed8' : '#94a3b8', color: '#fff', fontWeight: 700, fontSize: '0.75rem', cursor: canApprove && busyId === null ? 'pointer' : 'not-allowed', display: 'flex', justifyContent: 'center', alignItems: 'center', gap: '6px' }}
                  >
                    <QrCode size={14} /> {busyId === device.id ? 'Creating QR…' : 'Generate permanent QR'}
                  </button>
                )}
                <div style={{ display: 'flex', gap: '0.5rem', marginTop: '0.65rem' }}>
                  <button
                    type="button"
                    onClick={() => remapDevice(device)}
                    disabled={!canApprove || busyId !== null || Boolean(device.dispatchLease)}
                    style={{ flex: 1, padding: '7px 8px', border: '1px solid #64748b', borderRadius: '8px', background: '#fff', color: '#334155', fontWeight: 700, fontSize: '0.7rem', cursor: !canApprove || busyId !== null || device.dispatchLease ? 'not-allowed' : 'pointer', opacity: device.dispatchLease ? 0.55 : 1 }}
                  >
                    {busyId === device.id ? 'Updating…' : 'Remap queue'}
                  </button>
                  {device.status === 'ACTIVE' ? (
                    <button
                      type="button"
                      onClick={() => disableDevice(device)}
                      disabled={!canApprove || busyId !== null || Boolean(device.dispatchLease)}
                      style={{ flex: 1, padding: '7px 8px', border: '1px solid #dc2626', borderRadius: '8px', background: '#fff', color: '#b91c1c', fontWeight: 700, fontSize: '0.7rem', cursor: !canApprove || busyId !== null || device.dispatchLease ? 'not-allowed' : 'pointer', opacity: device.dispatchLease ? 0.55 : 1 }}
                    >
                      Disable printer
                    </button>
                  ) : device.status === 'DISABLED' ? (
                    <button
                      type="button"
                      onClick={() => enableDevice(device)}
                      disabled={!canApprove || busyId !== null || Boolean(device.dispatchLease)}
                      style={{ flex: 1, padding: '7px 8px', border: '1px solid #059669', borderRadius: '8px', background: '#fff', color: '#047857', fontWeight: 700, fontSize: '0.7rem', cursor: !canApprove || busyId !== null || device.dispatchLease ? 'not-allowed' : 'pointer', opacity: device.dispatchLease ? 0.55 : 1 }}
                    >
                      Enable printer
                    </button>
                  ) : null}
                </div>
              </article>
            ))}
          </div>
        )}
      </div>

      {qrPreview && (
        <div role="dialog" aria-modal="true" aria-label="Physical printer QR preview" style={{ position: 'fixed', inset: 0, zIndex: 10000, background: 'rgba(15,23,42,0.68)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '1rem' }}>
          <div style={{ background: '#fff', borderRadius: '14px', padding: '1.25rem', width: '100%', maxWidth: '430px', textAlign: 'center', position: 'relative' }}>
            <button type="button" onClick={() => setQrPreview(null)} aria-label="Close QR preview" style={{ position: 'absolute', right: '0.75rem', top: '0.75rem', border: 0, background: 'transparent', cursor: 'pointer' }}>
              <X size={18} />
            </button>
            <h3 style={{ margin: '0.25rem 1.5rem 0.2rem', fontSize: '1rem', color: '#0f172a' }}>{qrPreview.device.displayName}</h3>
            <p style={{ margin: '0 0 1rem', fontSize: '0.75rem', color: '#64748b' }}>{qrPreview.device.machine?.name || 'Machine'} · {qrPreview.qr.label || 'Permanent customer QR'}</p>
            <div style={{ display: 'inline-block', padding: '12px', border: '1px solid #e2e8f0', borderRadius: '12px', background: '#fff' }}>
              <QRCodeSVG value={qrPreview.qr.targetUrl} size={224} level="H" includeMargin />
            </div>
            <p style={{ margin: '0.8rem 0', fontSize: '0.7rem', color: '#64748b', overflowWrap: 'anywhere' }}>{qrPreview.qr.targetUrl}</p>
            <button type="button" onClick={copyQrUrl} style={{ padding: '8px 14px', borderRadius: '8px', border: '1px solid #cbd5e1', background: '#fff', cursor: 'pointer', fontWeight: 600, fontSize: '0.75rem', display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
              <Copy size={14} /> Copy customer URL
            </button>
            <p style={{ margin: '0.85rem 0 0', fontSize: '0.68rem', color: '#64748b' }}>This QR is permanently bound to this physical printer. Do not swap it with another printer's QR.</p>
          </div>
        </div>
      )}
    </section>
  );
};
