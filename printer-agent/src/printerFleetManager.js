const { evaluatePrinterReadiness } = require('./printerStatusMapping');
const ACTIVE_DEVICE_STATUS = 'ACTIVE';
const STATUS_QUERY_STAGGER_MS = 9000;
const VALID_DEVICE_STATUSES = new Set([
  'DISCOVERY_REQUIRED',
  'PENDING_APPROVAL',
  'ACTIVE',
  'DISABLED',
  'MAINTENANCE'
]);

class PrinterFleetError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'PrinterFleetError';
    this.code = code;
  }
}

function normalizeDeviceRecord(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    throw new PrinterFleetError('INVALID_DEVICE_REGISTRY', 'Printer registry contains a malformed device record.');
  }

  const id = typeof record.id === 'string' ? record.id.trim() : '';
  if (!id || id.length > 128 || !/^[A-Za-z0-9_-]+$/.test(id)) {
    throw new PrinterFleetError('INVALID_DEVICE_ID', 'Printer registry contains an invalid PrinterDevice ID.');
  }

  const status = typeof record.status === 'string' ? record.status.trim().toUpperCase() : '';
  if (!VALID_DEVICE_STATUSES.has(status)) {
    throw new PrinterFleetError('INVALID_DEVICE_STATUS', `Printer device ${id} has an unsupported lifecycle status.`);
  }

  let windowsPrinterName = null;
  if (record.windowsPrinterName !== null && record.windowsPrinterName !== undefined) {
    if (typeof record.windowsPrinterName !== 'string') {
      throw new PrinterFleetError('INVALID_QUEUE_NAME', `Printer device ${id} has an invalid Windows queue name.`);
    }
    windowsPrinterName = record.windowsPrinterName.trim();
    if (!windowsPrinterName || windowsPrinterName.length > 256 || /[\u0000-\u001f\u007f]/.test(windowsPrinterName)) {
      throw new PrinterFleetError('INVALID_QUEUE_NAME', `Printer device ${id} has an invalid Windows queue name.`);
    }
  }

  const approvedAt = typeof record.approvedAt === 'string' && record.approvedAt.trim()
    ? record.approvedAt.trim()
    : null;
  const portName = typeof record.portName === 'string' && record.portName.trim()
    ? record.portName.trim()
    : null;
  const connectionType = typeof record.connectionType === 'string'
    ? record.connectionType.trim()
    : null;
  if (connectionType !== null && !['USB', 'Network', 'Unknown'].includes(connectionType)) {
    throw new PrinterFleetError('INVALID_CONNECTION_TYPE', `Printer device ${id} has an invalid approved connection type.`);
  }

  return {
    id,
    displayName: typeof record.displayName === 'string' ? record.displayName : windowsPrinterName || id,
    windowsPrinterName,
    portName,
    connectionType,
    status,
    approvedAt,
    sortOrder: Number.isFinite(record.sortOrder) ? record.sortOrder : 0
  };
}

/**
 * Maintains an in-memory view of server-registered printers for one Machine.
 *
 * getDeviceRegistry must be backed by the authenticated Agent/Machine channel.
 * Discovery alone is never approval. Only ACTIVE records with approval evidence
 * and an exact queue-name match receive a monitor or can resolve for printing.
 */
class PrinterFleetManager {
  constructor(options = {}) {
    if (typeof options.discoverPrinters !== 'function') {
      throw new PrinterFleetError('DISCOVERY_PROVIDER_REQUIRED', 'A Windows printer discovery provider is required.');
    }
    if (typeof options.getDeviceRegistry !== 'function') {
      throw new PrinterFleetError('REGISTRY_PROVIDER_REQUIRED', 'An authenticated PrinterDevice registry provider is required.');
    }

    this.discoverPrinters = options.discoverPrinters;
    this.getDeviceRegistry = options.getDeviceRegistry;
    this.monitorFactory = typeof options.monitorFactory === 'function'
      ? options.monitorFactory
      : () => null;
    this.maxDevices = Number.isInteger(options.maxDevices) ? options.maxDevices : 10;
    if (this.maxDevices < 1 || this.maxDevices > 10) {
      throw new PrinterFleetError('INVALID_FLEET_LIMIT', 'The supported PrinterGo fleet limit is 1 to 10 devices per PC.');
    }

    this.journal = options.journal || null;
    this.devices = new Map();
    this.monitors = new Map();
    this.discoveredPrinters = [];
    this.isPollingJob = (jobId) => {
      if (!jobId) return false;
      for (const monitor of this.monitors.values()) {
        if (typeof monitor?.isPollingJob === 'function' && monitor.isPollingJob(jobId)) {
          return true;
        }
      }
      return false;
    };
    this.lastRefreshAt = null;
    this.statusCheckTimers = new Set();
    this.statusSweepPromise = null;
    this.lastStatusCheckAt = 0;
    this.refreshGeneration = 0;
  }

  cancelPendingStatusChecks() {
    for (const timer of this.statusCheckTimers) clearTimeout(timer);
    this.statusCheckTimers.clear();

    for (const monitor of this.monitors.values()) {
      if (monitor && typeof monitor.dispose === 'function') {
        monitor.dispose();
      }
    }
  }

  invalidateStatusChecks() {
    // In-flight discovery results from the previous socket/fleet lifecycle must be ignored.
    this.refreshGeneration += 1;
    this.statusSweepPromise = null;
    this.lastStatusCheckAt = 0;
    this.cancelPendingStatusChecks();
  }

  async refresh() {
    // Cancel delayed checks and invalidate in-flight results before replacing the fleet.
    this.invalidateStatusChecks();

    // A failed discovery/registry refresh must not leave stale print mappings active.
    this.devices.clear();
    this.monitors.clear();
    this.discoveredPrinters = [];
    this.lastRefreshAt = null;

    const [discovered, registry] = await Promise.all([
      this.discoverPrinters(),
      this.getDeviceRegistry()
    ]);

    if (!Array.isArray(discovered) || !Array.isArray(registry)) {
      throw new PrinterFleetError('INVALID_FLEET_RESPONSE', 'Discovery and device registry providers must return arrays.');
    }
    if (registry.length > this.maxDevices) {
      throw new PrinterFleetError(
        'FLEET_LIMIT_EXCEEDED',
        `This Agent supports at most ${this.maxDevices} registered printers per Windows PC.`
      );
    }

    const discoveredByName = new Map();
    for (const printer of discovered) {
      const name = printer && typeof printer.windowsPrinterName === 'string'
        ? printer.windowsPrinterName.trim()
        : '';
      if (!name) {
        throw new PrinterFleetError('INVALID_DISCOVERY_RECORD', 'Discovered printer is missing its exact Windows queue name.');
      }
      const normalizedName = name.toLowerCase();
      if (discoveredByName.has(normalizedName)) {
        throw new PrinterFleetError('DUPLICATE_DISCOVERED_QUEUE', `Duplicate discovered queue: ${name}`);
      }
      discoveredByName.set(normalizedName, { ...printer, windowsPrinterName: name });
    }

    const seenIds = new Set();
    const seenQueueNames = new Set();
    const normalized = registry.map(normalizeDeviceRecord);
    const nextDevices = new Map();
    const nextMonitors = new Map();

    for (const device of normalized) {
      if (seenIds.has(device.id)) {
        throw new PrinterFleetError('DUPLICATE_DEVICE_ID', `Duplicate PrinterDevice ID: ${device.id}`);
      }
      seenIds.add(device.id);

      if (device.windowsPrinterName) {
        const queueKey = device.windowsPrinterName.toLowerCase();
        if (seenQueueNames.has(queueKey)) {
          throw new PrinterFleetError(
            'DUPLICATE_APPROVED_QUEUE',
            `A Windows queue is assigned to more than one PrinterDevice: ${device.windowsPrinterName}`
          );
        }
        seenQueueNames.add(queueKey);
      }

      const discoveredPrinter = device.windowsPrinterName
        ? discoveredByName.get(device.windowsPrinterName.toLowerCase()) || null
        : null;
      const approvalValid = device.status === ACTIVE_DEVICE_STATUS && !!device.approvedAt;
      let canPrint = approvalValid && !!discoveredPrinter;
      let reason = null;

      if (device.status !== ACTIVE_DEVICE_STATUS) {
        reason = 'ADMIN_APPROVAL_REQUIRED';
      } else if (!device.approvedAt) {
        reason = 'APPROVAL_EVIDENCE_MISSING';
      } else if (!device.windowsPrinterName) {
        reason = 'WINDOWS_QUEUE_NOT_BOUND';
      } else if (!discoveredPrinter) {
        reason = 'WINDOWS_QUEUE_NOT_PRESENT';
      } else if (!device.portName || !device.connectionType || !discoveredPrinter.portName || !discoveredPrinter.connectionType) {
        canPrint = false;
        reason = 'APPROVED_PORT_BINDING_MISSING';
      } else if (
        device.portName.toLowerCase() !== String(discoveredPrinter.portName).trim().toLowerCase() ||
        device.connectionType !== discoveredPrinter.connectionType
      ) {
        canPrint = false;
        reason = 'PRINTER_PORT_BINDING_MISMATCH';
      } else {
        const readiness = evaluatePrinterReadiness(discoveredPrinter);
        if (!readiness.canPrint) {
          canPrint = false;
          reason = readiness.reason === 'PRINTER_OFFLINE'
            ? 'PRINTER_OFFLINE'
            : (readiness.reason === 'PRINTER_BUSY' ? 'PRINTER_BUSY' : 'PRINTER_ERROR_STATE');
        }
      }

      // Monitoring is diagnostic, not dispatch authorization. Keep a monitor
      // for every approved, exactly matched queue even when its current state
      // is Unknown/offline/error; resolveForPrint still requires canPrint=true.
      if (approvalValid && discoveredPrinter) {
        const monitor = this.monitorFactory({
          printerDevice: device,
          discoveredPrinter,
          printerName: discoveredPrinter.windowsPrinterName,
          journal: this.journal
        });
        const supportsStatusMonitoring = monitor && (
          typeof monitor.checkPrinterStatusFromInventory === 'function' ||
          typeof monitor.checkPrinterStatus === 'function'
        );
        if (!supportsStatusMonitoring) {
          if (canPrint) {
            canPrint = false;
            reason = 'DEVICE_MONITOR_UNAVAILABLE';
          }
        } else {
          nextMonitors.set(device.id, monitor);
        }
      }

      const view = {
        ...device,
        availability: discoveredPrinter ? 'QUEUE_PRESENT' : 'QUEUE_MISSING',
        canPrint,
        reason,
        discoveredPrinter
      };
      nextDevices.set(device.id, view);
    }

    // Publish a complete, internally consistent snapshot only after all rows pass validation.
    this.devices = nextDevices;
    this.monitors = nextMonitors;
    this.discoveredPrinters = Array.from(discoveredByName.values());
    this.lastRefreshAt = new Date().toISOString();
    return this.listDevices();
  }

  listDevices() {
    return Array.from(this.devices.values())
      .sort((a, b) => a.sortOrder - b.sortOrder)
      .map((device) => ({ ...device, discoveredPrinter: device.discoveredPrinter ? { ...device.discoveredPrinter } : null }));
  }

  getDiscoveredPrinters() {
    return this.discoveredPrinters.map((printer) => ({ ...printer }));
  }

  getDevice(printerDeviceId) {
    const device = this.devices.get(printerDeviceId);
    return device ? { ...device, discoveredPrinter: device.discoveredPrinter ? { ...device.discoveredPrinter } : null } : null;
  }

  getMonitor(printerDeviceId) {
    return this.monitors.get(printerDeviceId) || null;
  }

  assertCurrentBinding(printerDeviceId, discoveredPrinters) {
    const device = this.devices.get(printerDeviceId);
    if (!device || !device.canPrint || !device.discoveredPrinter) {
      throw new PrinterFleetError(
        'PRINTER_DEVICE_NOT_APPROVED_OR_AVAILABLE',
        'The requested PrinterDevice is not approved and present on this PC. Refusing physical dispatch.'
      );
    }
    if (!Array.isArray(discoveredPrinters)) {
      throw new PrinterFleetError('CURRENT_DISCOVERY_INVALID', 'Fresh Windows printer discovery did not return a valid inventory.');
    }

    const queueName = device.windowsPrinterName.toLowerCase();
    const matches = discoveredPrinters.filter((printer) =>
      typeof printer?.windowsPrinterName === 'string' &&
      printer.windowsPrinterName.trim().toLowerCase() === queueName
    );
    if (matches.length !== 1) {
      throw new PrinterFleetError('CURRENT_QUEUE_NOT_UNIQUE', 'The approved Windows printer queue is missing or ambiguous in fresh discovery.');
    }

    const current = matches[0];
    const currentPortName = typeof current.portName === 'string' ? current.portName.trim() : '';
    const currentConnectionType = typeof current.connectionType === 'string' ? current.connectionType.trim() : '';
    if (!device.portName || !device.connectionType || !currentPortName || !currentConnectionType) {
      throw new PrinterFleetError('APPROVED_PORT_BINDING_MISSING', 'Approved or freshly discovered physical port metadata is missing.');
    }
    if (
      device.portName.toLowerCase() !== currentPortName.toLowerCase() ||
      device.connectionType !== currentConnectionType
    ) {
      throw new PrinterFleetError('PRINTER_PORT_BINDING_MISMATCH', 'The Windows queue is now bound to a different physical port. Dispatch refused.');
    }

    const readiness = evaluatePrinterReadiness(current);
    if (!readiness.canPrint) {
      throw new PrinterFleetError(readiness.reason || 'PRINTER_NOT_READY', 'Fresh Windows printer telemetry does not confirm an idle, healthy printer. Dispatch refused.');
    }
    return { ...current, windowsPrinterName: device.windowsPrinterName };
  }

  resolveForPrint(printerDeviceId) {
    const device = this.devices.get(printerDeviceId);
    if (!device || !device.canPrint || !device.discoveredPrinter) {
      throw new PrinterFleetError(
        'PRINTER_DEVICE_NOT_APPROVED_OR_AVAILABLE',
        'The requested PrinterDevice is not approved and present on this PC. Refusing physical dispatch.'
      );
    }

    return {
      printerDeviceId: device.id,
      windowsPrinterName: device.discoveredPrinter.windowsPrinterName,
      displayName: device.displayName,
      monitor: this.getMonitor(printerDeviceId)
    };
  }

  checkPrinterStatuses(socket) {
    const now = Date.now();
    const statusCheckIntervalMs = 60000;
    if (this.statusSweepPromise) return 0;
    if (this.lastStatusCheckAt && now - this.lastStatusCheckAt < statusCheckIntervalMs) return 0;

    const monitorEntries = Array.from(this.monitors.entries())
      .filter(([, monitor]) => monitor && (
        typeof monitor.checkPrinterStatusFromInventory === 'function' ||
        typeof monitor.checkPrinterStatus === 'function'
      ));
    if (monitorEntries.length === 0) return 0;

    this.lastStatusCheckAt = now;
    const generation = this.refreshGeneration;
    const sweepPromise = (async () => {
      try {
        // One fresh Windows CIM snapshot is shared by every approved printer monitor.
        const inventory = await this.discoverPrinters();
        if (generation !== this.refreshGeneration) return;
        if (!Array.isArray(inventory)) {
          throw new PrinterFleetError('INVALID_STATUS_INVENTORY', 'Windows printer status inventory must be an array.');
        }

        const inventoryByName = new Map();
        for (const record of inventory) {
          const name = record && typeof record.windowsPrinterName === 'string'
            ? record.windowsPrinterName.trim()
            : '';
          if (!name) continue;
          const key = name.toLowerCase();
          const matches = inventoryByName.get(key) || [];
          matches.push(record);
          inventoryByName.set(key, matches);
        }

        for (const [deviceId, monitor] of monitorEntries) {
          if (generation !== this.refreshGeneration || this.monitors.get(deviceId) !== monitor) continue;
          const device = this.devices.get(deviceId);
          if (!device || !device.windowsPrinterName) continue;

          const matches = inventoryByName.get(device.windowsPrinterName.toLowerCase()) || [];
          if (matches.length !== 1) {
            if (typeof monitor.reportStatusQueryError === 'function') {
              monitor.reportStatusQueryError(socket, matches.length === 0
                ? 'Printer Queue Missing or Renamed'
                : 'Printer Queue Discovery Is Ambiguous');
            } else {
              monitor.checkPrinterStatus?.(socket);
            }
            continue;
          }

          const current = matches[0];
          const currentPortName = typeof current.portName === 'string' ? current.portName.trim() : '';
          const currentConnectionType = typeof current.connectionType === 'string' ? current.connectionType.trim() : '';
          const bindingMatches = device.portName && device.connectionType && currentPortName && currentConnectionType &&
            device.portName.toLowerCase() === currentPortName.toLowerCase() &&
            device.connectionType === currentConnectionType;

          if (!bindingMatches) {
            if (typeof monitor.reportStatusQueryError === 'function') {
              monitor.reportStatusQueryError(socket, 'Approved Printer Port Binding Changed; Status Not Trusted');
            } else {
              monitor.checkPrinterStatus?.(socket);
            }
            continue;
          }

          try {
            if (typeof monitor.checkPrinterStatusFromInventory === 'function') {
              monitor.checkPrinterStatusFromInventory(socket, current);
            } else {
              monitor.checkPrinterStatus?.(socket);
            }
          } catch (monitorError) {
            monitor.reportStatusQueryError?.(socket, 'Printer Status Processing Failed');
            console.error('[FLEET_STATUS] Monitor processing failed for device ' + deviceId + ': ' + monitorError.message);
          }
        }
      } catch (error) {
        if (generation !== this.refreshGeneration) return;
        for (const [deviceId, monitor] of monitorEntries) {
          if (this.monitors.get(deviceId) !== monitor) continue;
          if (typeof monitor.reportStatusQueryError === 'function') {
            monitor.reportStatusQueryError(socket, 'Windows Printer Inventory Unavailable');
          } else {
            monitor.checkPrinterStatus?.(socket);
          }
        }
        console.error('[FLEET_STATUS] Shared Windows printer inventory failed: ' + error.message);
      }
    })();

    this.statusSweepPromise = sweepPromise;
    const clearSweep = () => {
      if (this.statusSweepPromise === sweepPromise) this.statusSweepPromise = null;
    };
    sweepPromise.then(clearSweep, clearSweep);
    return monitorEntries.length;
  }
}

PrinterFleetManager.STATUS_QUERY_STAGGER_MS = STATUS_QUERY_STAGGER_MS;

module.exports = {
  PrinterFleetError,
  PrinterFleetManager,
  normalizeDeviceRecord
};
