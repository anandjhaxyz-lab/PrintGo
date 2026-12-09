import React, { useState, useEffect, useLayoutEffect, useRef, useCallback } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import axios from 'axios';
import { io } from 'socket.io-client';
import { AdminLogin } from '../components/admin/AdminLogin';
import {
  updatePrinterDeviceStatusFromSocketEvent,
  appendPrinterDeviceTelemetryHistory
} from '../utils/printerDeviceTelemetry';
import { getApiUrl } from '../utils/apiConfig';
import { AdminSidebar } from '../components/admin/AdminSidebar';
import { AdminTopbar } from '../components/admin/AdminTopbar';

// Views
import { OverviewView } from '../components/admin/views/OverviewView';
import { JobsView } from '../components/admin/views/JobsView';
import { PrintersView } from '../components/admin/views/PrintersView';
import { CustomersView } from '../components/admin/views/CustomersView';
import { PaymentsView } from '../components/admin/views/PaymentsView';
import { RefundsView } from '../components/admin/views/RefundsView';
import { InvoicesView } from '../components/admin/views/InvoicesView';
import { PricingView } from '../components/admin/views/PricingView';
import { AdvertisementsView } from '../components/admin/views/AdvertisementsView';
import { ReconciliationView } from '../components/admin/views/ReconciliationView';
import { ShopOperatorsView } from '../components/admin/views/ShopOperatorsView';
import { ReportsView } from '../components/admin/views/ReportsView';
import { AuditLogsView } from '../components/admin/views/AuditLogsView';

const API_URL = getApiUrl();
const ADMIN_TABS = new Set([
  'overview', 'jobs', 'printers', 'customers', 'payments', 'refunds',
  'invoices', 'pricing', 'advertisements', 'reconciliation', 'shop', 'reports', 'audit'
]);
const getAdminTabFromSearch = (search) => {
  const requestedTab = new URLSearchParams(search).get('tab');
  return ADMIN_TABS.has(requestedTab) ? requestedTab : 'overview';
};

/**
 * Safely updates machine online status from server socket events,
 * dropping stale, out-of-order, or invalid timestamp events.
 */
export const updateMachineFromSocketEvent = (prevMachines, payload) => {
  if (!payload || !payload.machineId || !Array.isArray(prevMachines)) {
    return prevMachines || [];
  }

  const { machineId, lastOnline, isOnline } = payload;

  return prevMachines.map(m => {
    if (m.id !== machineId) return m;

    // Validate incoming timestamp
    const incomingTime = lastOnline ? new Date(lastOnline).getTime() : NaN;
    const hasValidIncoming = !Number.isNaN(incomingTime);

    // Validate existing timestamp
    const existingTime = m.lastOnline ? new Date(m.lastOnline).getTime() : NaN;
    const hasValidExisting = !Number.isNaN(existingTime);

    // If we already have a known valid existing timestamp, an incoming event with
    // a missing or invalid timestamp must not overwrite the valid timestamp or online status.
    if (hasValidExisting && !hasValidIncoming) {
      return m;
    }

    // If both are valid timestamps, reject stale/duplicate events:
    // Ignore incoming event if incomingTime <= existingTime
    if (hasValidExisting && hasValidIncoming && incomingTime <= existingTime) {
      return m;
    }

    return {
      ...m,
      ...(hasValidIncoming ? { lastOnline } : {}),
      isOnline: isOnline === true
    };
  });
};

const AdminDashboard = () => {
  const location = useLocation();
  const navigate = useNavigate();

  // Authentication & Session
  const [isAuthenticated, setIsAuthenticated] = useState(false);
  const [isAuthChecking, setIsAuthChecking] = useState(true);
  const [currentUser, setCurrentUser] = useState(null);
  const [authError, setAuthError] = useState('');

  // Navigation & Filters
  const [currentTab, setCurrentTab] = useState(() => getAdminTabFromSearch(location.search));
  const [period, setPeriod] = useState('30d');
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [printersRefreshKey, setPrintersRefreshKey] = useState(0);
  const isMountedRef = useRef(true);
  const currentTabRef = useRef(currentTab);
  const dashboardRequestSeqRef = useRef(0);
  const inFlightDashboardRef = useRef(null);
  const inFlightDashboardPeriodRef = useRef(null);
  const inFlightDashboardSeqRef = useRef(0);

  useLayoutEffect(() => {
    currentTabRef.current = currentTab;
  }, [currentTab]);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  // Authoritative Data States
  const [overviewStats, setOverviewStats] = useState(null);
  const [chartsData, setChartsData] = useState(null);
  const [jobs, setJobs] = useState([]);
  const [machines, setMachines] = useState([]);
  const [payments, setPayments] = useState([]);
  const [refunds, setRefunds] = useState([]);
  const [invoices, setInvoices] = useState([]);
  const [creditNotes, setCreditNotes] = useState([]);
  const [customers, setCustomers] = useState([]);
  const [operators, setOperators] = useState([]);
  const [pricingProfiles, setPricingProfiles] = useState([]);
  const [reconciliationRecords, setReconciliationRecords] = useState([]);
  const [auditLogs, setAuditLogs] = useState([]);
  const [companies, setCompanies] = useState([]);

  // Telemetry & Hardware Realtime
  const [printerStatus, setPrinterStatus] = useState({ isError: false, message: 'Online' });
  const [telemetryHistory, setTelemetryHistory] = useState([]);
  const [printerDeviceStatuses, setPrinterDeviceStatuses] = useState({});

  // Verify stored token on mount
  useEffect(() => {
    const token = localStorage.getItem('adminToken');
    if (token) {
      axios.defaults.headers.common['Authorization'] = `Bearer ${token}`;
      verifyToken();
    } else {
      setIsAuthChecking(false);
    }
  }, []);

  const verifyToken = async () => {
    try {
      const res = await axios.get(`${API_URL}/api/auth/me`);
      if (res.data?.success && res.data.user) {
        setIsAuthenticated(true);
        setCurrentUser(res.data.user);
      } else {
        throw new Error('Invalid token');
      }
    } catch {
      setIsAuthenticated(false);
      setCurrentUser(null);
      localStorage.removeItem('adminToken');
      delete axios.defaults.headers.common['Authorization'];
    } finally {
      setIsAuthChecking(false);
    }
  };

  const handleLogin = async (email, password) => {
    setAuthError('');
    try {
      const response = await axios.post(`${API_URL}/api/auth/login`, { email, password });
      if (response.data.success) {
        const token = response.data.token;
        localStorage.setItem('adminToken', token);
        axios.defaults.headers.common['Authorization'] = `Bearer ${token}`;
        setIsAuthenticated(true);
        setCurrentUser(response.data.user);
      }
    } catch (err) {
      setAuthError(err.response?.data?.error || 'Authentication failed. Please check your credentials.');
    }
  };

  const handleLogout = () => {
    localStorage.removeItem('adminToken');
    delete axios.defaults.headers.common['Authorization'];
    setIsAuthenticated(false);
    setCurrentUser(null);
    setPrinterDeviceStatuses({});
  };

  // Primary data loader
  const loadDashboardData = useCallback(async ({ force = false, triggerPrintersRefresh = false } = {}) => {
    if (!isAuthenticated) return;
    if (!force && inFlightDashboardRef.current && inFlightDashboardPeriodRef.current === period) {
      return inFlightDashboardRef.current;
    }

    const requestSeq = ++dashboardRequestSeqRef.current;
    if (triggerPrintersRefresh && currentTabRef.current === 'printers') {
      setPrintersRefreshKey((value) => value + 1);
    }
    setIsRefreshing(true);

    const requestPromise = (async () => {
      try {
        const [
          overviewRes,
          chartsRes,
          jobsRes,
          machinesRes,
          paymentsRes,
          refundsRes,
          invoicesRes,
          creditNotesRes,
          customersRes,
          pricingRes,
          reconciliationRes,
          operatorsRes,
          auditLogsRes
        ] = await Promise.allSettled([
          axios.get(`${API_URL}/api/admin/analytics/overview?period=${period}`),
          axios.get(`${API_URL}/api/admin/analytics/sales-charts?period=${period}`),
          axios.get(`${API_URL}/api/jobs`),
          currentUser?.role === 'SUPERADMIN'
            ? axios.get(`${API_URL}/api/admin/machines`)
            : axios.get(`${API_URL}/api/machines/my-machines`),
          axios.get(`${API_URL}/api/admin/payments`),
          axios.get(`${API_URL}/api/admin/refunds`),
          axios.get(`${API_URL}/api/admin/invoices`),
          axios.get(`${API_URL}/api/admin/credit-notes`),
          axios.get(`${API_URL}/api/admin/customers`),
          axios.get(`${API_URL}/api/admin/pricing`),
          axios.get(`${API_URL}/api/admin/reconciliation`),
          axios.get(`${API_URL}/api/admin/operators`),
          axios.get(`${API_URL}/api/admin/audit-logs`),
        ]);

        if (!isMountedRef.current || requestSeq !== dashboardRequestSeqRef.current) {
          return;
        }

        if (overviewRes.status === 'fulfilled' && overviewRes.value.data?.success) {
          setOverviewStats(overviewRes.value.data.data);
        }
        if (chartsRes.status === 'fulfilled' && chartsRes.value.data?.success) {
          setChartsData(chartsRes.value.data.data);
        }
        if (jobsRes.status === 'fulfilled' && jobsRes.value.data?.success) {
          setJobs(jobsRes.value.data.jobs || []);
        }
        if (machinesRes.status === 'fulfilled') {
          const list = machinesRes.value.data?.data?.machines || machinesRes.value.data?.machines || [];
          if (Array.isArray(list)) {
            setMachines(list);
          }
        }
        if (paymentsRes.status === 'fulfilled' && paymentsRes.value.data?.success) {
          setPayments(paymentsRes.value.data.payments || []);
        }
        if (refundsRes.status === 'fulfilled' && refundsRes.value.data?.success) {
          setRefunds(refundsRes.value.data.refunds || []);
        }
        if (invoicesRes.status === 'fulfilled' && invoicesRes.value.data?.success) {
          setInvoices(invoicesRes.value.data.invoices || []);
        }
        if (creditNotesRes.status === 'fulfilled' && creditNotesRes.value.data?.success) {
          setCreditNotes(creditNotesRes.value.data.creditNotes || []);
        }
        if (customersRes.status === 'fulfilled' && customersRes.value.data?.success) {
          setCustomers(customersRes.value.data.customers || []);
        }
        if (pricingRes.status === 'fulfilled' && pricingRes.value.data?.data) {
          setPricingProfiles(pricingRes.value.data.data.profiles || []);
        }
        if (reconciliationRes.status === 'fulfilled' && reconciliationRes.value.data?.success) {
          setReconciliationRecords(reconciliationRes.value.data.records || []);
        }
        if (operatorsRes.status === 'fulfilled' && operatorsRes.value.data?.success) {
          setOperators(operatorsRes.value.data.operators || []);
        }
        if (auditLogsRes.status === 'fulfilled' && auditLogsRes.value.data?.success) {
          setAuditLogs(auditLogsRes.value.data.logs || []);
        }

        // Fetch companies if Superadmin
        if (currentUser?.role === 'SUPERADMIN') {
          const compRes = await axios.get(`${API_URL}/api/admin/companies`).catch(() => null);
          if (isMountedRef.current && requestSeq === dashboardRequestSeqRef.current && compRes?.data?.data?.companies) {
            setCompanies(compRes.data.data.companies);
          }
        }
      } catch (err) {
        if (isMountedRef.current && requestSeq === dashboardRequestSeqRef.current) {
          console.error('Failed to load dashboard data:', err);
        }
      } finally {
        if (inFlightDashboardSeqRef.current === requestSeq) {
          inFlightDashboardRef.current = null;
          inFlightDashboardPeriodRef.current = null;
        }
        if (isMountedRef.current && requestSeq === dashboardRequestSeqRef.current) {
          setIsRefreshing(false);
        }
      }
    })();

    inFlightDashboardRef.current = requestPromise;
    inFlightDashboardPeriodRef.current = period;
    inFlightDashboardSeqRef.current = requestSeq;
    return requestPromise;
  }, [isAuthenticated, period, currentUser?.role]);

  const handleTopbarRefresh = useCallback(() => {
    return loadDashboardData({ triggerPrintersRefresh: currentTabRef.current === 'printers' });
  }, [loadDashboardData]);

  const handlePrintersViewRefresh = useCallback((options = {}) => {
    return loadDashboardData({
      force: options?.force === true,
      triggerPrintersRefresh: false
    });
  }, [loadDashboardData]);

  const handleChildDataRefresh = useCallback(() => {
    return loadDashboardData({ force: true, triggerPrintersRefresh: false });
  }, [loadDashboardData]);

  // Re-fetch when authenticated or period changes
  useEffect(() => {
    if (isAuthenticated) {
      loadDashboardData({ force: true });
    }
  }, [isAuthenticated, period, loadDashboardData]);

  // Socket.IO Realtime integration
  useEffect(() => {
    if (!isAuthenticated) return;
    const token = localStorage.getItem('adminToken');
    const socket = io(API_URL || undefined, {
      transports: ['websocket'],
      auth: { token }
    });

    let overviewRefreshTimer = null;

    const scheduleOverviewRefresh = () => {
      if (overviewRefreshTimer) {
        clearTimeout(overviewRefreshTimer);
      }
      overviewRefreshTimer = setTimeout(() => {
        axios.get(`${API_URL}/api/admin/analytics/overview?period=${period}`)
          .then(res => {
            if (res.data?.success && res.data?.data) {
              setOverviewStats(res.data.data);
            }
          })
          .catch(() => {});
      }, 400);
    };

    socket.on('job_status_changed', (updatedJob) => {
      setJobs(prev => {
        const exists = prev.find(j => j.id === updatedJob.id);
        if (exists) return prev.map(j => {
          if (j.id !== updatedJob.id) return j;
          const merged = { ...j, ...updatedJob };
          // Status-only Prisma updates may omit relations. Preserve the previously
          // loaded payment relation so a recorded Service Value is not shown as Unpaid.
          if (!Object.prototype.hasOwnProperty.call(updatedJob, 'payment')) {
            merged.payment = j.payment;
          }
          return merged;
        });
        return [updatedJob, ...prev];
      });
      // Refresh KPIs softly
      axios.get(`${API_URL}/api/admin/analytics/overview?period=${period}`)
        .then(res => res.data?.success && setOverviewStats(res.data.data))
        .catch(() => {});
    });

    socket.on('printer_status_update', (status) => {
      setPrinterStatus({ isError: status.isError, message: status.errorMessage || 'Online' });
      if (status.telemetry) {
        setTelemetryHistory(prev => appendPrinterDeviceTelemetryHistory(prev, status));
      }
      if (status?.machineId) {
        setMachines(prev => prev.map(m => {
          if (m.id === status.machineId) {
            return {
              ...m,
              printerModel: status.printerModel || status.printerName || m.printerModel || 'Unknown',
              connectionType: status.connectionType || m.connectionType || 'Unknown',
              paymentMode: status.paymentMode || m.paymentMode || 'CASH_AT_COUNTER',
              isOnline: typeof status.isReady === 'boolean' ? status.isReady : !status.isError,
              hardwareStatus: status.status || m.hardwareStatus,
              statusMessage: status.statusMessage || m.statusMessage,
              lastOnline: new Date().toISOString(),
            };
          }
          return m;
        }));
        scheduleOverviewRefresh();
      }
    });

    socket.on('printer_device_status_update', (status) => {
      setPrinterDeviceStatuses(prev => updatePrinterDeviceStatusFromSocketEvent(prev, status));
      if (status?.telemetry) {
        setTelemetryHistory(prev => appendPrinterDeviceTelemetryHistory(prev, status));
      }
    });

    socket.on('printer_kiosk_telemetry', (status) => {
      if (status?.telemetry) {
        setTelemetryHistory(prev => appendPrinterDeviceTelemetryHistory(prev, status));
      }
    });

    socket.on('printer_heartbeat', (payload) => {
      setMachines(prev => updateMachineFromSocketEvent(prev, payload));
    });

    socket.on('printer_disconnected', (payload) => {
      setMachines(prev => updateMachineFromSocketEvent(prev, payload));
    });

    return () => {
      if (overviewRefreshTimer) {
        clearTimeout(overviewRefreshTimer);
      }
      socket.disconnect();
    };
  }, [isAuthenticated, period]);

  // Periodic soft refresh of machine status while dashboard is open (keeps 90s heartbeat status fresh)
  useEffect(() => {
    if (!isAuthenticated) return;
    const interval = setInterval(() => {
      const fetchMachines = currentUser?.role === 'SUPERADMIN'
        ? axios.get(`${API_URL}/api/admin/machines`)
        : axios.get(`${API_URL}/api/machines/my-machines`);
      fetchMachines
        .then(res => {
          const list = res.data?.data?.machines || res.data?.machines || [];
          if (Array.isArray(list)) {
            setMachines(list);
          }
        })
        .catch(() => {});
    }, 45000);
    return () => clearInterval(interval);
  }, [isAuthenticated, currentUser]);

  // Actions
  const handleSavePricingProfile = async (profileData) => {
    const res = await axios.post(`${API_URL}/api/admin/pricing`, profileData);
    if (res.data?.status === 'success') {
      const updated = await axios.get(`${API_URL}/api/admin/pricing`);
      if (updated.data?.data?.profiles) setPricingProfiles(updated.data.data.profiles);
    }
    return res.data;
  };

  const handleInitiateRefund = async (refundPayload) => {
    const res = await axios.post(`${API_URL}/api/admin/refunds`, refundPayload);
    if (res.data?.success) {
      loadDashboardData();
    }
    return res.data;
  };

  const handleRunReconciliation = async (options) => {
    const res = await axios.post(`${API_URL}/api/admin/reconciliation/run`, options);
    if (res.data?.success) {
      const updated = await axios.get(`${API_URL}/api/admin/reconciliation`);
      if (updated.data?.success) setReconciliationRecords(updated.data.records);
    }
    return res.data;
  };

  const handleResolveDiscrepancy = async (recordId, resolutionNotes) => {
    const res = await axios.post(`${API_URL}/api/admin/reconciliation/${recordId}/resolve`, { resolutionNotes });
    if (res.data?.success) {
      setReconciliationRecords(prev => prev.map(r => r.id === recordId ? { ...r, resolved: true, resolutionNotes } : r));
    }
    return res.data;
  };

  // Keep the active admin module in the URL so refresh, bookmarks, and browser Back/Forward restore it.
  useEffect(() => {
    const tabFromUrl = getAdminTabFromSearch(location.search);
    setCurrentTab((current) => current === tabFromUrl ? current : tabFromUrl);
  }, [location.search]);

  if (isAuthChecking) {
    return (
      <div
        role="status"
        aria-live="polite"
        style={{
          minHeight: '100vh',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          gap: '14px',
          background: '#0b1220',
          color: '#e2e8f0'
        }}
      >
        <div style={{
          width: 46,
          height: 46,
          borderRadius: 12,
          border: '1px solid rgba(212,175,55,0.65)',
          display: 'grid',
          placeItems: 'center',
          color: '#D4AF37',
          fontWeight: 900,
          letterSpacing: '0.04em'
        }}>S3K</div>
        <span style={{ fontSize: '0.9rem', color: '#94a3b8' }}>Restoring secure admin session…</span>
        <span aria-hidden="true" style={{
          width: 22,
          height: 22,
          borderRadius: '50%',
          border: '2px solid rgba(148,163,184,0.25)',
          borderTopColor: '#D4AF37',
          animation: 's3k-admin-auth-spin 0.8s linear infinite'
        }} />
        <style>{'@keyframes s3k-admin-auth-spin { to { transform: rotate(360deg); } }'}</style>
      </div>
    );
  }

  if (!isAuthenticated) {
    return <AdminLogin onLogin={handleLogin} authError={authError} />;
  }

  const isSuperadmin = currentUser?.role === 'SUPERADMIN';

  const handleSelectTab = (tab) => {
    if (!ADMIN_TABS.has(tab)) return;
    setCurrentTab(tab);
    const params = new URLSearchParams(location.search);
    params.set('tab', tab);
    navigate({ pathname: location.pathname, search: `?${params.toString()}`, hash: location.hash });
  };

  // Tab Header Details
  const getTabHeader = () => {
    switch (currentTab) {
      case 'overview': return { title: 'Executive Overview', subtitle: 'Live business performance, real collections, and hardware status' };
      case 'jobs': return { title: 'Print Jobs Ledger', subtitle: 'Filter, inspect, and trace physical print jobs across all shops' };
      case 'printers': return { title: 'Printers & Hardware Fleet', subtitle: 'Real-time telemetry, paper/toner supplies, and connection status' };
      case 'customers': return { title: 'Customer Directory', subtitle: 'Customer contact records, printing history, and engagement' };
      case 'payments': return { title: 'Payments Ledger', subtitle: 'Gateway transactions, verified collections, and simulated test receipts' };
      case 'refunds': return { title: 'Refunds & Recovery', subtitle: 'Customer refund tracking and statutory credit note issuance' };
      case 'invoices': return { title: 'Invoices & Statutory Credit Notes', subtitle: 'GST tax invoices, credit adjustment records, and downloadable PDFs' };
      case 'pricing': return { title: 'Dynamic Pricing Profiles', subtitle: 'Admin-controlled print rates, paper surcharges, and live price simulator' };
      case 'advertisements': return { title: 'Advertisement Display Management', subtitle: 'Upload promotional photos & videos, configure duration, and reorder kiosk slides' };
      case 'reconciliation': return { title: 'Financial Reconciliation Engine', subtitle: 'Automated ledger anomaly detection, gateway checks, and dispute resolution' };
      case 'shop': return { title: 'Shop & Operators Management', subtitle: 'Company profiles, kiosk assignments, and operator access controls' };
      case 'reports': return { title: 'Data Export Center', subtitle: 'Download authoritative CSV records for accounting and tax audits' };
      case 'audit': return { title: 'System & Security Audit Logs', subtitle: 'Append-only activity ledger and security events trail' };
      default: return { title: 'Admin Dashboard', subtitle: '' };
    }
  };

  const header = getTabHeader();

  return (
    <div className="admin-wrapper">
      {/* Dark Navy Sidebar */}
      <AdminSidebar
        currentTab={currentTab}
        onSelectTab={handleSelectTab}
        user={currentUser}
        onLogout={handleLogout}
        isOpen={sidebarOpen}
        onClose={() => setSidebarOpen(false)}
      />

      {/* Main Workspace Canvas */}
      <div className="admin-content-area">
        <AdminTopbar
          title={header.title}
          subtitle={header.subtitle}
          period={period}
          onPeriodChange={currentTab === 'overview' || currentTab === 'reports' ? setPeriod : null}
          onRefresh={handleTopbarRefresh}
          refreshTitle={currentTab === 'printers'
            ? 'Refresh dashboard overview, machines, counter QRs, and Multi-Printer Fleet'
            : 'Refresh active dashboard data'}
          isRefreshing={isRefreshing}
          onToggleSidebar={() => setSidebarOpen(!sidebarOpen)}
          isLive={!printerStatus.isError}
        />

        <main className="admin-main-body">
          {currentTab === 'overview' && (
            <OverviewView stats={overviewStats} charts={chartsData} isLoading={isRefreshing && !overviewStats} />
          )}

          {currentTab === 'jobs' && (
            <JobsView jobs={jobs} machines={machines} onRefresh={handleChildDataRefresh} />
          )}

          {currentTab === 'printers' && (
            <PrintersView
              machines={machines}
              telemetryHistory={telemetryHistory}
              printerStatus={printerStatus}
              currentUser={currentUser}
              printerDeviceStatuses={printerDeviceStatuses}
              refreshKey={printersRefreshKey}
              onRefresh={handlePrintersViewRefresh}
            />
          )}

          {currentTab === 'customers' && (
            <CustomersView customers={customers} />
          )}

          {currentTab === 'payments' && (
            <PaymentsView payments={payments} onRefresh={handleChildDataRefresh} />
          )}

          {currentTab === 'refunds' && (
            <RefundsView refunds={refunds} onInitiateRefund={handleInitiateRefund} isSuperadmin={isSuperadmin} />
          )}

          {currentTab === 'invoices' && (
            <InvoicesView invoices={invoices} creditNotes={creditNotes} onRefresh={handleChildDataRefresh} />
          )}

          {currentTab === 'pricing' && (
            <PricingView pricingProfiles={pricingProfiles} onSaveProfile={handleSavePricingProfile} isSuperadmin={isSuperadmin} />
          )}

          {currentTab === 'advertisements' && (
            <AdvertisementsView isSuperadmin={isSuperadmin} />
          )}

          {currentTab === 'reconciliation' && (
            <ReconciliationView
              records={reconciliationRecords}
              onRunReconciliation={handleRunReconciliation}
              onResolveDiscrepancy={handleResolveDiscrepancy}
              isSuperadmin={isSuperadmin}
            />
          )}

          {currentTab === 'shop' && (
            <ShopOperatorsView companies={companies} machines={machines} operators={operators} isSuperadmin={isSuperadmin} />
          )}

          {currentTab === 'reports' && (
            <ReportsView period={period} />
          )}

          {currentTab === 'audit' && (
            <AuditLogsView logs={auditLogs} />
          )}
        </main>
      </div>
    </div>
  );
};

export default AdminDashboard;
