const hasConfiguredValue = (value) => {
  if (typeof value !== 'string') return false;
  const normalized = value.trim().toLowerCase();
  return Boolean(normalized) && !['unknown', 'n/a', 'na', 'not reported', 'not set', 'to be confirmed'].includes(normalized);
};

export const isPlaceholderMachine = (
  machine,
  { hasQrHistory = false, hasActiveDeviceQr = false } = {}
) => {
  if (!machine || machine.status !== 'INACTIVE') return false;

  const hasOperationalEvidence = Boolean(
    machine.lastOnline ||
    machine.isOnline === true ||
    machine.agentOnline === true ||
    (Array.isArray(machine.printerStatuses) && machine.printerStatuses.length > 0) ||
    (Array.isArray(machine.printerDevices) && machine.printerDevices.some((device) => device?.status === 'ACTIVE'))
  );

  return !hasConfiguredValue(machine.printerModel)
    && !hasConfiguredValue(machine.connectionType)
    && !hasOperationalEvidence
    && !hasQrHistory
    && !hasActiveDeviceQr;
};