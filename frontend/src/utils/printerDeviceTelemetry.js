export const updatePrinterDeviceStatusFromSocketEvent = (previousStatuses, payload) => {
  const currentStatuses = previousStatuses && typeof previousStatuses === 'object' ? previousStatuses : {};
  const printerDeviceId = typeof payload?.printerDeviceId === 'string' ? payload.printerDeviceId.trim() : '';
  const incomingTimestamp = typeof payload?.lastTelemetryAt === 'string' ? Date.parse(payload.lastTelemetryAt) : NaN;
  if (!printerDeviceId || !Number.isFinite(incomingTimestamp)) return currentStatuses;

  const currentTimestamp = Date.parse(currentStatuses[printerDeviceId]?.lastTelemetryAt || '');
  if (Number.isFinite(currentTimestamp) && incomingTimestamp < currentTimestamp) return currentStatuses;
  return { ...currentStatuses, [printerDeviceId]: payload };
};
