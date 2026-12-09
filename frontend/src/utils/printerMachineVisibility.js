const hasConfiguredValue = (value) => {
  if (typeof value !== 'string') return false;
  const normalized = value.trim().toLowerCase();
  return Boolean(normalized) && !['unknown', 'n/a', 'na', 'not reported', 'not set', 'to be confirmed'].includes(normalized);
};

const hasApprovedPhysicalDevice = (devices) => (
  Array.isArray(devices) && devices.some((device) => (
    device?.status === 'ACTIVE'
    && Boolean(device.approvedAt)
    && typeof device.windowsPrinterName === 'string'
    && device.windowsPrinterName.trim().length > 0
  ))
);

// Historical heartbeats/revoked QRs are not live operation. A physical child
// printer keeps its Machine visible only after explicit approval and an exact
// Windows queue binding, matching the backend's QR/dispatch authorization gate.
export const isPlaceholderMachine = (
  machine,
  { hasActiveQr = false, hasActiveDeviceQr = false } = {}
) => {
  if (!machine || machine.status === 'SUSPENDED') return false;

  const hasOperationalEvidence = Boolean(
    machine.isOnline === true ||
    machine.agentOnline === true ||
    hasApprovedPhysicalDevice(machine.printerDevices)
  );

  return !hasConfiguredValue(machine.printerModel)
    && !hasConfiguredValue(machine.connectionType)
    && !hasOperationalEvidence
    && !hasActiveQr
    && !hasActiveDeviceQr;
};