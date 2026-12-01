export const getMachineIdsWithActiveDeviceQr = (devices = []) => new Set(
  devices
    .filter((device) => device?.status === 'ACTIVE' && device?.activeQr?.status === 'ACTIVE' && device.machineId)
    .map((device) => device.machineId)
);

export const shouldShowLegacyCounterQr = ({ machineHasActiveDeviceQr, qrStatus }) => (
  !machineHasActiveDeviceQr || qrStatus === 'ACTIVE'
);
