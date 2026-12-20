'use strict';

const SAFE_JOB_SCALAR_FIELDS = [
  'id',
  'shortId',
  'status',
  'cost',
  'machineId',
  'printerDeviceId',
  'printerWindowsQueueName',
  'paymentId',
  'paymentMode',
  'color',
  'duplex',
  'copies',
  'pagesToPrint',
  'pageRangeType',
  'customRange',
  'paperSize',
  'paperType',
  'isTest',
  'printAttempts',
  'legacyAttemptsUnknown',
  'reservedForRetry',
  'createdAt',
  'updatedAt'
];

/**
 * Builds a sanitized Socket.IO `job_status_changed` payload from a raw PrintJob
 * or minimal status object. Never exposes secrets (`encryptedKey`, `iv`),
 * session/pricing internals (`pricingSnapshot`), raw relations (`payment`,
 * `invoice`, `refund`, `customer`), or storage paths (`document.filename`).
 */
function sanitizeJobStatusEventPayload(job, extra = {}) {
  if (!job || typeof job !== 'object') return null;

  const sanitized = {};
  for (const field of SAFE_JOB_SCALAR_FIELDS) {
    if (job[field] !== undefined) {
      sanitized[field] = job[field];
    }
  }

  if (job.machine && typeof job.machine === 'object') {
    const safeMachine = {};
    if (job.machine.id !== undefined) safeMachine.id = job.machine.id;
    if (job.machine.name !== undefined) safeMachine.name = job.machine.name;
    if (job.machine.companyId !== undefined) safeMachine.companyId = job.machine.companyId;
    if (Object.keys(safeMachine).length > 0) {
      sanitized.machine = safeMachine;
    }
  }

  if (job.document && typeof job.document === 'object') {
    const safeDocument = {};
    if (job.document.id !== undefined) safeDocument.id = job.document.id;
    if (job.document.originalName !== undefined) safeDocument.originalName = job.document.originalName;
    if (job.document.pages !== undefined) safeDocument.pages = job.document.pages;
    if (Object.keys(safeDocument).length > 0) {
      sanitized.document = safeDocument;
    }
  }

  const resolvedStatus = extra.status !== undefined ? extra.status : sanitized.status;
  if (resolvedStatus !== undefined) sanitized.status = resolvedStatus;

  const resolvedError = extra.error !== undefined ? extra.error : job.error;
  if (resolvedError !== undefined) sanitized.error = resolvedError;

  const resolvedCode = extra.code !== undefined ? extra.code : job.code;
  if (resolvedCode !== undefined) sanitized.code = resolvedCode;

  return sanitized;
}

/**
 * Computes deduplicated authorized Socket.IO rooms for a job update.
 * Uses `superadmins` once (never dual-emitting to `admins` + `superadmins`),
 * scopes tenant updates to `company_<id>`, and targets `machine_<id>` / `job_<shortId>`.
 */
function getAuthorizedJobStatusRooms(job, extra = {}) {
  if (!job || typeof job !== 'object') return [];

  const rooms = new Set();
  const machineId = extra.machineId !== undefined ? extra.machineId : (job.machineId || job.machine?.id);
  const shortId = extra.shortId !== undefined ? extra.shortId : job.shortId;
  const companyId = extra.companyId !== undefined ? extra.companyId : job.machine?.companyId;

  if (machineId) rooms.add(`machine_${machineId}`);
  if (shortId) rooms.add(`job_${shortId}`);
  if (companyId) rooms.add(`company_${companyId}`);
  rooms.add('superadmins');

  return Array.from(rooms);
}

/**
 * Emits a sanitized `job_status_changed` event strictly to authorized rooms.
 * Never performs unscoped global `io.emit`.
 */
function emitJobStatusChanged(io, job, extra = {}) {
  if (!io || typeof io.to !== 'function') return null;
  const payload = sanitizeJobStatusEventPayload(job, extra);
  if (!payload) return null;

  const rooms = Array.isArray(extra.rooms) && extra.rooms.length > 0
    ? Array.from(new Set(extra.rooms.filter(Boolean)))
    : getAuthorizedJobStatusRooms(job, extra);

  for (const room of rooms) {
    io.to(room).emit('job_status_changed', payload);
  }
  return payload;
}

/**
 * Controller fallback emitter: emits sanitized room-scoped `job_status_changed`
 * only when Prisma's `global.io` hook could not already emit on the same Socket.IO
 * instance (prevents duplicate broadcasts in production while supporting unit tests
 * that mock Prisma and inject `app.set('io', mockIo)`).
 */
function emitJobStatusChangedIfNotGlobal(io, job, extra = {}) {
  if (!io || (global.io && io === global.io)) return null;
  return emitJobStatusChanged(io, job, extra);
}

module.exports = {
  SAFE_JOB_SCALAR_FIELDS,
  sanitizeJobStatusEventPayload,
  getAuthorizedJobStatusRooms,
  emitJobStatusChanged,
  emitJobStatusChangedIfNotGlobal
};
