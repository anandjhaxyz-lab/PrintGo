/**
 * Merge a machine-level socket status event into the current customer printer
 * metadata without replacing the physical printer identity selected by its QR.
 */
export const mergePrinterInfoWithMachineStatus = (previous, statusData) => ({
  ...(previous || {}),
  // The QR/session response is authoritative for a dedicated physical printer.
  // Machine-wide events may carry the parent machine name, not the child device name.
  name: previous?.name || statusData?.name || 'Counter Printer',
  location: previous?.location || statusData?.location || 'Front Desk',
  model: previous?.model || statusData?.printerModel || 'Unknown',
  isOnline: statusData?.isReady ?? statusData?.isOnline ?? false,
  hardwareStatus: statusData?.hardwareStatus || statusData?.status || (statusData?.isOnline ? 'ONLINE' : 'AGENT_OFFLINE'),
  statusMessage: statusData?.statusMessage,
  paperStatus: statusData?.paperStatus,
  tonerStatus: statusData?.tonerStatus,
  jamStatus: statusData?.jamStatus,
});
