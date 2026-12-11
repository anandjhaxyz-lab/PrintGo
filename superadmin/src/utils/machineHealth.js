export function getMachineHardwareHealth(machine) {
  return machine?.hardwareStatus || machine?.healthStatus || 'UNKNOWN';
}
