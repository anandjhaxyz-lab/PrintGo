'use strict';

/**
 * Fail-closed machine-scoped rollout for multi-printer QR and dispatch.
 * In production an explicit machine allowlist is mandatory whenever the
 * global feature gate is enabled. Use '*' only for a deliberate full rollout.
 */
function parseMachineAllowlist(rawValue) {
  if (typeof rawValue !== 'string' || rawValue.trim() === '') return [];
  return [...new Set(rawValue.split(',').map((value) => value.trim()).filter(Boolean))];
}

function isMultiPrinterDispatchEnabled(machineId, env = process.env) {
  if (env.ENABLE_MULTI_PRINTER_DISPATCH !== 'true') return false;

  const allowlist = parseMachineAllowlist(env.MULTI_PRINTER_DISPATCH_MACHINE_IDS);
  if (allowlist.length === 0) {
    // Preserve local/test ergonomics, but production must never open globally
    // through a bare feature flag.
    return String(env.NODE_ENV || '').toLowerCase() !== 'production';
  }

  if (allowlist.includes('*')) return true;
  if (typeof machineId !== 'string' || machineId.trim() === '') return false;
  return allowlist.includes(machineId.trim());
}

module.exports = {
  parseMachineAllowlist,
  isMultiPrinterDispatchEnabled
};
