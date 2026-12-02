export const updatePrinterDeviceStatusFromSocketEvent = (previousStatuses, payload) => {
  const currentStatuses = previousStatuses && typeof previousStatuses === 'object' ? previousStatuses : {};
  const printerDeviceId = typeof payload?.printerDeviceId === 'string' ? payload.printerDeviceId.trim() : '';
  const incomingTimestamp = typeof payload?.lastTelemetryAt === 'string' ? Date.parse(payload.lastTelemetryAt) : NaN;
  if (!printerDeviceId || !Number.isFinite(incomingTimestamp)) return currentStatuses;

  const currentTimestamp = Date.parse(currentStatuses[printerDeviceId]?.lastTelemetryAt || '');
  if (Number.isFinite(currentTimestamp) && incomingTimestamp < currentTimestamp) return currentStatuses;
  return { ...currentStatuses, [printerDeviceId]: payload };
};


export const appendPrinterDeviceTelemetryHistory = (previousHistory, payload, now = new Date()) => {
  const history = Array.isArray(previousHistory) ? previousHistory : [];
  const telemetry = payload?.telemetry;
  if (!telemetry || typeof telemetry !== 'object' || Array.isArray(telemetry)) return history;

  const referenceDate = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(referenceDate.getTime())) return history;

  const timestampValue = payload.lastTelemetryAt === undefined || payload.lastTelemetryAt === null
    ? referenceDate.toISOString()
    : payload.lastTelemetryAt;
  const incomingTimestamp = Date.parse(timestampValue);
  if (!Number.isFinite(incomingTimestamp)) return history;

  const latestTimestamp = Date.parse(history[history.length - 1]?.lastTelemetryAt || '');
  if (Number.isFinite(latestTimestamp) && incomingTimestamp <= latestTimestamp) return history;

  const memoryUsage = Number.parseFloat(String(telemetry.memoryUsage ?? ''));
  const point = {
    ...payload,
    lastTelemetryAt: timestampValue,
    time: referenceDate.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
    memVal: Number.isFinite(memoryUsage) ? memoryUsage : 0
  };

  return [...history, point].slice(-30);
};
