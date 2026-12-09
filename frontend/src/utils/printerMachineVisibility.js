const hasConfiguredValue = (value) => {
  if (typeof value !== 'string') return false;
  const normalized = value.trim().toLowerCase();
  return Boolean(normalized) && !['unknown', 'n/a', 'na', 'not reported', 'not set', 'to be confirmed'].includes(normalized);
};

// A stale heartbeat or revoked QR in the ledger is history, not current operation.
// Keep a machine visible when it has a live Agent, an active physical printer,
// or an active permanent QR. Suspended machines remain visible for administration.
export const isPlaceholderMachine = (
  machine,
  { hasActiveQr = false, hasActiveDeviceQr = false } = {}
) => {
  if (!machine || machine.status === 'SUSPENDED') return false;

  const hasOperationalEvidence = Boolean(
    machine.isOnline === true ||
    machine.agentOnline === true ||
    (Array.isArray(machine.printerDevices) && machine.printerDevices.some((device) => device?.status === 'ACTIVE'))
  );

  return !hasConfiguredValue(machine.printerModel)
    && !hasConfiguredValue(machine.connectionType)
    && !hasOperationalEvidence
    && !hasActiveQr
    && !hasActiveDeviceQr;
};
