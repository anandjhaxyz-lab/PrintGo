export const updatePrinterDeviceStatusFromSocketEvent = (previousStatuses, payload) => {
  const currentStatuses = previousStatuses && typeof previousStatuses === 'object' ? previousStatuses : {};
  const printerDeviceId = typeof payload?.printerDeviceId === 'string' ? payload.printerDeviceId.trim() : '';
  const incomingTimestamp = typeof payload?.lastTelemetryAt === 'string' ? Date.parse(payload.lastTelemetryAt) : NaN;
  if (!printerDeviceId || !Number.isFinite(incomingTimestamp)) return currentStatuses;

  const currentTimestamp = Date.parse(currentStatuses[printerDeviceId]?.lastTelemetryAt || '');
  if (Number.isFinite(currentTimestamp) && incomingTimestamp < currentTimestamp) return currentStatuses;
  return { ...currentStatuses, [printerDeviceId]: payload };
};

/**
 * Host OS telemetry belongs to a kiosk Machine, not to an individual printer.
 * The agent can broadcast the same host sample through several compatibility
 * socket events while iterating its printer fleet. Keep one ordered history per
 * machine and deduplicate identical sample timestamps within that machine.
 */
export const appendKioskTelemetryHistory = (previousByMachine, payload, now = new Date()) => {
  const histories = previousByMachine && typeof previousByMachine === 'object' && !Array.isArray(previousByMachine)
    ? previousByMachine
    : {};
  const machineId = typeof payload?.machineId === 'string' ? payload.machineId.trim() : '';
  const telemetry = payload?.telemetry;
  if (!machineId || !telemetry || typeof telemetry !== 'object' || Array.isArray(telemetry)) return histories;

  const referenceDate = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(referenceDate.getTime())) return histories;

  const timestampValue = payload.lastTelemetryAt ?? referenceDate.toISOString();
  const incomingTimestamp = Date.parse(timestampValue);
  if (!Number.isFinite(incomingTimestamp)) return histories;

  const history = Array.isArray(histories[machineId]) ? histories[machineId] : [];
  const latestTimestamp = Date.parse(history[history.length - 1]?.lastTelemetryAt || '');
  // All printer packets from one synchronous host sweep represent the same OS sample.
  // Collapse events within the same second and reject stale samples per machine.
  if (Number.isFinite(latestTimestamp) && Math.floor(incomingTimestamp / 1000) <= Math.floor(latestTimestamp / 1000)) return histories;

  const memoryUsage = Number.parseFloat(String(telemetry.memoryUsage ?? ''));
  const point = {
    machineId,
    lastTelemetryAt: new Date(incomingTimestamp).toISOString(),
    time: referenceDate.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
    memVal: Number.isFinite(memoryUsage) ? memoryUsage : 0,
    telemetry: {
      memoryUsage: telemetry.memoryUsage ?? 'N/A',
      uptime: telemetry.uptime ?? 'N/A',
      platform: telemetry.platform ?? 'N/A',
      arch: telemetry.arch ?? 'N/A'
    }
  };

  return { ...histories, [machineId]: [...history, point].slice(-30) };
};
