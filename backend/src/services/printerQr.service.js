const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const prisma = require('../utils/prisma');
const AppError = require('../utils/AppError');
const logger = require('../utils/logger');
const { getPricingProfile, serializePublicPricingProfile } = require('./pricing.service');
const { resolveCashfreeEnv } = require('../config/cashfree.config');
const { isDemoPaymentPermitted, isDemoAccessCodeRequired } = require('../utils/demoPaymentGuard');
const { DEFAULT_PAYMENT_MODE } = require('../constants/paymentModes');
const { getMachineAvailability, getPrinterDeviceAvailability } = require('./printerAvailability.service');

const isMultiPrinterDispatchEnabled = () => process.env.ENABLE_MULTI_PRINTER_DISPATCH === 'true';
const isLegacyPlaceholderDevice = (device) => Boolean(
  device &&
  device.isDefault === true &&
  device.status === 'DISCOVERY_REQUIRED' &&
  !device.approvedAt &&
  !device.windowsPrinterName
);

/**
 * Validates that an IP or hostname is not private/loopback in production.
 */
const isPrivateOrLoopbackHost = (hostname) => {
  const normalized = (hostname || '').toLowerCase().trim();
  if (normalized === 'localhost' || normalized === '127.0.0.1' || normalized === '::1') {
    return true;
  }
  // RFC 1918 and loopback checks
  if (/^127\./.test(normalized)) return true;
  if (/^10\./.test(normalized)) return true;
  if (/^192\.168\./.test(normalized)) return true;
  if (/^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(normalized)) return true;
  if (normalized.endsWith('.local')) return true;
  return false;
};

/**
 * Builds the canonical public customer scan URL for a given public code.
 * Fails closed in production if public URL is missing, invalid, non-HTTPS, or private.
 */
const getPublicQrUrl = (publicCode) => {
  const configuredDomain = process.env.PUBLIC_APP_URL || process.env.PUBLIC_FRONTEND_URL || process.env.FRONTEND_URL;
  const isProduction = process.env.NODE_ENV === 'production';

  if (!configuredDomain) {
    if (isProduction) {
      throw new AppError('Public QR URL configuration error: PUBLIC_APP_URL must be configured in production', 500);
    }
    return `http://localhost:5173/p/${publicCode}`;
  }

  // Parse candidate URL (take first if comma-separated)
  const candidate = configuredDomain.split(',')[0].trim().replace(/\/+$/, '');
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new AppError('Public QR URL configuration error: invalid URL format in PUBLIC_APP_URL', 500);
  }

  if (isProduction) {
    if (parsed.protocol !== 'https:') {
      throw new AppError('Public QR URL security error: Production QR URL must use HTTPS', 500);
    }
    if (isPrivateOrLoopbackHost(parsed.hostname)) {
      throw new AppError('Public QR URL security error: Private LAN or loopback addresses are forbidden in production QR codes', 500);
    }
  }

  return `${candidate}/p/${publicCode}`;
};

/**
 * Generates a cryptographically secure, high-entropy, URL-safe random public code.
 * 32 bytes = 256 bits of true randomness.
 */
const generateSecurePublicCode = () => {
  const rawBytes = crypto.randomBytes(32).toString('base64url');
  return `pq_${rawBytes}`;
};

/**
 * Verifies that a user has authorization over a machine.
 * Superadmin can access all; Franchisee/Staff can only access machines belonging to their company.
 */
const verifyMachineAccess = async (machineId, user) => {
  const machine = await prisma.machine.findUnique({
    where: { id: machineId },
    include: { company: true }
  });

  if (!machine) {
    throw new AppError('Target printer not found', 404);
  }

  if (user && user.role !== 'SUPERADMIN') {
    if (!machine.companyId || machine.companyId !== user.companyId) {
      throw new AppError('Access denied: You do not have permission to manage this printer', 403);
    }
  }

  return machine;
};

/**
 * Verifies that a PrinterDevice is approved, active, queue-bound, and belongs
 * to a Machine the current operator is allowed to manage.
 */
const verifyPrinterDeviceAccess = async (printerDeviceId, user = null) => {
  if (!printerDeviceId) throw new AppError('printerDeviceId is required', 400);
  const device = await prisma.printerDevice.findUnique({
    where: { id: printerDeviceId },
    include: {
      machine: {
        select: { id: true, name: true, location: true, status: true, printerModel: true, paymentMode: true, companyId: true }
      }
    }
  });
  if (!device || !device.machine) throw new AppError('Target physical printer was not found', 404);
  if (user && user.role !== 'SUPERADMIN') {
    if (!user.companyId || !device.machine?.companyId || device.machine.companyId !== user.companyId) {
      throw new AppError('Access denied: You do not have permission to manage this physical printer', 403);
    }
  }
  if (device.machine.status !== 'ACTIVE') {
    throw new AppError('Cannot create a customer QR for a suspended or inactive Machine', 409);
  }
  if (device.status !== 'ACTIVE' || !device.approvedAt || !device.windowsPrinterName?.trim()) {
    throw new AppError('PrinterDevice must be explicitly approved, ACTIVE and bound to an exact Windows queue before QR creation', 409);
  }
  return device;
};

/**
 * Generates a permanent QR bound to one approved physical PrinterDevice.
 * Multiple ACTIVE device QRs may coexist on one Machine; only one is allowed per Device.
 */
const generatePrinterDeviceQr = async (printerDeviceId, data = {}, user = null) => {
  if (!isMultiPrinterDispatchEnabled()) {
    throw new AppError('Device-specific customer QR activation is locked until per-printer Agent dispatch is enabled.', 503);
  }
  const device = await verifyPrinterDeviceAccess(printerDeviceId, user);
  const existingActive = await prisma.printerQr.findFirst({
    where: { printerDeviceId: device.id, status: 'ACTIVE' }
  });
  if (existingActive) {
    throw new AppError('An active QR already exists for this physical printer. Use replace to rotate it.', 409);
  }

  const rawLabel = typeof data.label === 'string' ? data.label.trim() : '';
  const label = rawLabel || device.displayName;
  if (!label || label.length > 120) {
    throw new AppError('QR label must be a non-empty value of at most 120 characters.', 400);
  }
  const operatorId = user ? (user.id || user.email) : 'SYSTEM';
  let created = null;

  for (let attempt = 0; attempt < 3; attempt++) {
    const publicCode = generateSecurePublicCode();
    try {
      created = await prisma.printerQr.create({
        data: {
          publicCode,
          label,
          status: 'ACTIVE',
          machineId: device.machineId,
          printerDeviceId: device.id,
          generatedBy: operatorId
        },
        include: {
          machine: { select: { id: true, name: true, location: true, status: true, printerModel: true } },
          printerDevice: { select: { id: true, displayName: true, printerModel: true, status: true } }
        }
      });
      break;
    } catch (error) {
      if (error.code === 'P2002') {
        const target = error.meta?.target;
        const targetText = typeof target === 'string' ? target : JSON.stringify(target || '');
        if (targetText.includes('printerDeviceId') || targetText.includes('printer_qrs_printer_device_active_unique')) {
          throw new AppError('An active QR already exists for this physical printer. Use replace to rotate it.', 409);
        }
        if (attempt < 2) continue;
      }
      throw error;
    }
  }

  if (!created) throw new AppError('Failed to generate a unique public QR code after retries', 500);
  logger.info(`Generated permanent device QR [${created.publicCode}] for device [${device.id}] on Machine [${device.machineId}] by [${operatorId}]`);
  return { ...created, targetUrl: getPublicQrUrl(created.publicCode) };
};

/**
 * Generates a new permanent dedicated QR code for a printer.
 * Strict Invariant: A machine may have at most one ACTIVE PrinterQr record.
 * Rejects with HTTP 409 if an ACTIVE QR already exists.
 * Does not silently replace an existing QR; explicit rotation must use replacePrinterQr.
 */
const generatePrinterQr = async (machineId, data = {}, user = null) => {
  if (!machineId) {
    throw new AppError('machineId is required to generate a dedicated printer QR', 400);
  }

  const machine = await verifyMachineAccess(machineId, user);

  if (machine.status === 'SUSPENDED') {
    throw new AppError('Cannot generate a QR for a suspended printer', 400);
  }

  // Pre-check invariant: reject if an ACTIVE QR already exists for this machine
  const existingActive = await prisma.printerQr.findFirst({
    where: {
      machineId: machine.id,
      status: 'ACTIVE',
      OR: [
        { printerDeviceId: null },
        { printerDevice: { is: { isDefault: true, status: 'DISCOVERY_REQUIRED', approvedAt: null, windowsPrinterName: null } } }
      ]
    }
  });

  if (existingActive) {
    throw new AppError('An active dedicated QR already exists for this printer. Use replace to rotate.', 409);
  }

  const label = (data.label || 'Front Desk Counter').trim();
  const operatorId = user ? (user.id || user.email) : 'SYSTEM';

  // Strictly bounded collision retry (max 3 attempts)
  let publicCode;
  let attempts = 0;
  let created = null;

  while (attempts < 3) {
    attempts++;
    publicCode = generateSecurePublicCode();
    try {
      created = await prisma.printerQr.create({
        data: {
          publicCode,
          label,
          status: 'ACTIVE',
          machineId: machine.id,
          generatedBy: operatorId
        },
        include: {
          machine: {
            select: { id: true, name: true, location: true, status: true, printerModel: true }
          }
        }
      });
      break;
    } catch (err) {
      // PostgreSQL partial unique index enforcement (printer_qrs_machine_id_active_unique)
      if (err.code === 'P2002') {
        const target = err.meta && (err.meta.target || JSON.stringify(err.meta));
        const targetStr = typeof target === 'string' ? target : JSON.stringify(target);
        if (
          targetStr.includes('machineId') ||
          targetStr.includes('printer_qrs_machine_id_active_unique') ||
          targetStr.includes('printer_qrs_machine_id_legacy_active_unique')
        ) {
          throw new AppError('An active dedicated QR already exists for this printer. Use replace to rotate.', 409);
        }
        // If publicCode collided (astronomically rare), retry
        if (attempts < 3) {
          continue;
        }
      }
      throw err;
    }
  }

  if (!created) {
    throw new AppError('Failed to generate a unique public code after retries', 500);
  }

  logger.info(`Generated permanent QR [${created.publicCode}] for machine [${machine.id}] by [${operatorId}]`);

  return {
    ...created,
    targetUrl: getPublicQrUrl(created.publicCode)
  };
};

/**
 * Lists dedicated printer QR records with pagination, filtering, and role scoping.
 */
const listPrinterQrs = async (user, query = {}) => {
  const { page = 1, limit = 50, machineId, status, search } = query;
  const skip = (Math.max(1, Number(page)) - 1) * Number(limit);

  const where = {};

  // Role scoping: non-superadmin users only see QRs for their company's machines
  if (user && user.role !== 'SUPERADMIN') {
    if (!user.companyId) {
      return { qrs: [], total: 0, page: Math.max(1, Number(page)), totalPages: 0 };
    }
    where.machine = { companyId: user.companyId };
  }

  if (machineId) {
    where.machineId = machineId;
  }
  if (query.printerDeviceId) where.printerDeviceId = String(query.printerDeviceId);
  if (query.legacyOnly === true || query.legacyOnly === 'true') {
    where.AND = [{
      OR: [
        { printerDeviceId: null },
        { printerDevice: { is: { isDefault: true, status: 'DISCOVERY_REQUIRED', approvedAt: null, windowsPrinterName: null } } }
      ]
    }];
  }

  if (status) {
    where.status = status;
  }

  if (search) {
    where.OR = [
      { publicCode: { contains: search, mode: 'insensitive' } },
      { label: { contains: search, mode: 'insensitive' } },
      { machine: { name: { contains: search, mode: 'insensitive' } } }
    ];
  }

  const [qrs, total] = await Promise.all([
    prisma.printerQr.findMany({
      where,
      skip,
      take: Number(limit),
      include: {
        machine: {
          select: { id: true, name: true, location: true, status: true, printerModel: true, companyId: true }
        },
        printerDevice: {
          select: { id: true, displayName: true, printerModel: true, status: true, windowsPrinterName: true }
        },
        _count: {
          select: { sessions: true }
        }
      },
      orderBy: { createdAt: 'desc' }
    }),
    prisma.printerQr.count({ where })
  ]);

  const qrsWithUrls = qrs.map(q => ({
    ...q,
    targetUrl: getPublicQrUrl(q.publicCode)
  }));

  return {
    qrs: qrsWithUrls,
    pagination: {
      page: Number(page),
      limit: Number(limit),
      total,
      pages: Math.ceil(total / Number(limit))
    }
  };
};

/**
 * Retrieves a single QR record by its internal UUID with machine details and audit metadata.
 * Defensive Check: Non-superadmin access is denied for orphaned or cross-tenant QRs.
 */
const getPrinterQrById = async (id, user = null) => {
  const qr = await prisma.printerQr.findUnique({
    where: { id },
    include: {
      machine: {
        select: { id: true, name: true, location: true, status: true, printerModel: true, companyId: true }
      },
      printerDevice: {
        select: {
          id: true,
          machineId: true,
          displayName: true,
          printerModel: true,
          windowsPrinterName: true,
          status: true,
          approvedAt: true,
          isDefault: true,
          healthStatus: true,
          lastTelemetryAt: true
        }
      },
      sessions: {
        take: 20,
        orderBy: { createdAt: 'desc' },
        select: { id: true, code: true, status: true, createdAt: true, expiresAt: true }
      },
      _count: {
        select: { sessions: true }
      }
    }
  });

  if (!qr) {
    throw new AppError('Printer QR not found', 404);
  }

  if (user && user.role !== 'SUPERADMIN') {
    if (!qr.machine || !qr.machine.companyId || qr.machine.companyId !== user.companyId) {
      throw new AppError('Access denied: You do not have permission to access this QR record', 403);
    }
  }

  return {
    ...qr,
    targetUrl: getPublicQrUrl(qr.publicCode)
  };
};

/**
 * Revokes a permanent QR code with mandatory audit reason (minimum 10 non-whitespace characters).
 * Uses row-level lock (FOR UPDATE) inside a transaction to eliminate TOCTOU race with session resolution.
 */
const revokePrinterQr = async (id, reason, user) => {
  if (!reason || typeof reason !== 'string' || reason.trim().length < 10) {
    throw new AppError('A meaningful revocation reason containing at least 10 non-whitespace characters is required', 400);
  }

  const operatorId = user ? (user.id || user.email) : 'SYSTEM';

  const result = await prisma.$transaction(async (tx) => {
    // Coordinate with resolvePrinterQr by locking the PrinterQr row
    const rows = await tx.$queryRawUnsafe(
      `SELECT pq.*, m."companyId" as machine_company_id
       FROM "PrinterQr" pq
       LEFT JOIN "Machine" m ON pq."machineId" = m.id
       LEFT JOIN "PrinterDevice" pd ON pq."printerDeviceId" = pd.id
       WHERE pq.id = $1
       FOR UPDATE OF pq`,
      id
    );

    if (!rows || rows.length === 0) {
      throw new AppError('Printer QR not found', 404);
    }

    const existingQr = rows[0];

    // Franchisee tenant authorization check
    if (user && user.role !== 'SUPERADMIN') {
      if (!existingQr.machineId || !existingQr.machine_company_id || existingQr.machine_company_id !== user.companyId) {
        throw new AppError('Access denied: You do not own the printer associated with this QR', 403);
      }
    }

    if (existingQr.status === 'REVOKED') {
      return {
        ...existingQr,
        targetUrl: getPublicQrUrl(existingQr.publicCode),
        alreadyRevoked: true
      };
    }

    const updatedQr = await tx.printerQr.update({
      where: { id },
      data: {
        status: 'REVOKED',
        revokedAt: new Date(),
        revokedBy: operatorId,
        revokedReason: reason.trim()
      },
      include: {
        machine: {
          select: { id: true, name: true, location: true, status: true, printerModel: true }
        }
      }
    });

    return {
      ...updatedQr,
      targetUrl: getPublicQrUrl(updatedQr.publicCode)
    };
  });

  logger.warn(`Printer QR [${result.publicCode}] for machine [${result.machineId}] REVOKED by [${operatorId}]. Reason: ${reason.trim()}`);

  return result;
};

/**
 * Replaces / rotates an existing QR code with a new secure token inside an atomic transaction.
 * Uses row-level lock (FOR UPDATE) to eliminate race conditions.
 */
const replacePrinterQr = async (id, data = {}, user = null) => {
  const reason = data.replacementReason || data.reason;
  if (!reason || typeof reason !== 'string' || reason.trim().length < 10) {
    throw new AppError('A meaningful replacement reason containing at least 10 non-whitespace characters is required', 400);
  }

  const operatorId = user ? (user.id || user.email) : 'SYSTEM';
  const newPublicCode = generateSecurePublicCode();
  const label = (data.label || 'Front Desk Counter').trim();

  const result = await prisma.$transaction(async (tx) => {
    // Acquire exclusive row lock on target PrinterQr record
    const rows = await tx.$queryRawUnsafe(
      `SELECT pq.*, m."companyId" as machine_company_id
       FROM "PrinterQr" pq
       LEFT JOIN "Machine" m ON pq."machineId" = m.id
       WHERE pq.id = $1
       FOR UPDATE OF pq`,
      id
    );

    if (!rows || rows.length === 0) {
      throw new AppError('Printer QR not found', 404);
    }

    const existingQr = rows[0];

    if (user && user.role !== 'SUPERADMIN') {
      if (!existingQr.machineId || !existingQr.machine_company_id || existingQr.machine_company_id !== user.companyId) {
        throw new AppError('Access denied: You do not own the printer associated with this QR', 403);
      }
    }

    if (existingQr.status === 'REPLACED') {
      throw new AppError('This QR code has already been replaced', 400);
    }
    if (existingQr.printerDeviceId) {
      const device = await tx.printerDevice.findUnique({ where: { id: existingQr.printerDeviceId } });
      if (!device || device.machineId !== existingQr.machineId) {
        throw new AppError('This QR code has an invalid physical printer mapping.', 403);
      }
      if (!isLegacyPlaceholderDevice(device)) {
        if (!isMultiPrinterDispatchEnabled()) {
          throw new AppError('Device-specific QR rotation is locked until per-printer Agent dispatch is enabled.', 503);
        }
        if (!device || device.machineId !== existingQr.machineId || device.status !== 'ACTIVE' || !device.approvedAt || !device.windowsPrinterName) {
          throw new AppError('The mapped physical printer is no longer approved and ACTIVE. QR rotation is blocked.', 409);
        }
      }
    }

    const archivedOldQr = await tx.printerQr.update({
      where: { id },
      data: {
        status: 'REPLACED',
        revokedAt: new Date(),
        revokedBy: operatorId,
        revokedReason: reason.trim()
      }
    });

    const newQr = await tx.printerQr.create({
      data: {
        publicCode: newPublicCode,
        label,
        status: 'ACTIVE',
        machineId: existingQr.machineId,
        printerDeviceId: existingQr.printerDeviceId || null,
        generatedBy: operatorId
      },
      include: {
        machine: {
          select: { id: true, name: true, location: true, status: true, printerModel: true }
        }
      }
    });

    return { archivedOldQr, newQr };
  });

  logger.info(`Printer QR [${result.archivedOldQr.publicCode}] replaced with [${result.newQr.publicCode}] by [${operatorId}]`);

  return {
    archivedOldQr: {
      ...result.archivedOldQr,
      targetUrl: getPublicQrUrl(result.archivedOldQr.publicCode)
    },
    newQr: {
      ...result.newQr,
      targetUrl: getPublicQrUrl(result.newQr.publicCode)
    }
  };
};

/**
 * Resolves a permanent physical QR code scanned by a customer and generates a fresh 60-minute session.
 * Eliminates TOCTOU race: Uses PostgreSQL row locking (FOR UPDATE) inside an interactive transaction.
 * Coordinate with revocation: if revocation is in progress or committed, resolution strictly fails closed (410).
 * Does NOT accept machineId from client. Binds session exclusively from server-side QR record.
 */
const resolvePrinterQr = async (publicCode) => {
  if (!publicCode || typeof publicCode !== 'string') {
    throw new AppError('publicCode is required to resolve a printer QR', 400);
  }

  const cleanCode = publicCode.trim();

  // Execute inside an interactive transaction with FOR UPDATE row locking on PrinterQr
  const { qr, session } = await prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRawUnsafe(
      `SELECT pq.*,
              m.id as machine_id,
              m.name as machine_name,
              m."printerModel" as machine_printer_model,
              m.location as machine_location,
              m.status as machine_status,
              m."paymentMode" as machine_payment_mode,
              pd.id as printer_device_id,
              pd."machineId" as printer_device_machine_id,
              pd."displayName" as printer_device_display_name,
              pd."printerModel" as printer_device_model,
              pd."windowsPrinterName" as printer_device_windows_printer_name,
              pd.status as printer_device_status,
              pd."approvedAt" as printer_device_approved_at,
              pd."isDefault" as printer_device_is_default
       FROM "PrinterQr" pq
       LEFT JOIN "Machine" m ON pq."machineId" = m.id
       LEFT JOIN "PrinterDevice" pd ON pq."printerDeviceId" = pd.id
       WHERE pq."publicCode" = $1
       FOR UPDATE OF pq`,
      cleanCode
    );

    if (!rows || rows.length === 0) {
      throw new AppError('Unrecognized printer QR code', 404);
    }

    const lockedQr = rows[0];

    if (lockedQr.status === 'REVOKED') {
      throw new AppError('This printer QR code has been revoked. Please scan the updated QR flyer on the printer counter.', 410);
    }

    if (lockedQr.status === 'REPLACED') {
      throw new AppError('This printer QR code has been replaced. Please scan the updated QR flyer on the printer counter.', 410);
    }

    if (lockedQr.status !== 'ACTIVE') {
      throw new AppError('This printer QR code is currently inactive.', 403);
    }
    const legacyPlaceholderDevice = lockedQr.printerDeviceId && isLegacyPlaceholderDevice({
      isDefault: lockedQr.printer_device_is_default,
      status: lockedQr.printer_device_status,
      approvedAt: lockedQr.printer_device_approved_at,
      windowsPrinterName: lockedQr.printer_device_windows_printer_name
    });
    if (lockedQr.printerDeviceId && (!lockedQr.printer_device_id || lockedQr.printer_device_machine_id !== lockedQr.machine_id)) {
      throw new AppError('This QR code has an invalid physical printer mapping.', 403);
    }
    if (lockedQr.printerDeviceId && !legacyPlaceholderDevice && !isMultiPrinterDispatchEnabled()) {
      throw new AppError('This physical printer QR is not active yet. Please contact shop staff.', 503);
    }

    if (!lockedQr.machineId || !lockedQr.machine_id) {
      throw new AppError('This QR code is not bound to a registered printer.', 400);
    }

    if (lockedQr.machine_status !== 'ACTIVE') {
      throw new AppError('This printer is currently offline or undergoing maintenance. Please contact shop staff.', 403);
    }
    // Device QR must still point at the same approved active child printer.
    // Legacy Machine-level QR records (printerDeviceId NULL) retain their behavior.
    if (lockedQr.printerDeviceId && !legacyPlaceholderDevice) {
      if (
        lockedQr.printer_device_id !== lockedQr.printerDeviceId ||
        lockedQr.printer_device_status !== 'ACTIVE' ||
        !lockedQr.printer_device_approved_at ||
        !lockedQr.printer_device_windows_printer_name
      ) {
        throw new AppError('This physical printer is no longer approved or active. Please contact shop staff.', 403);
      }
    }

    let legacyAliasDevice = null;
    if (legacyPlaceholderDevice || !lockedQr.printerDeviceId) {
      const aliasRows = await tx.$queryRawUnsafe(
        'SELECT * FROM "LegacyPrinterQrBinding" WHERE "printerQrId" = $1 AND status = $2 FOR UPDATE',
        lockedQr.id,
        'ACTIVE'
      );
      if (aliasRows.length > 1) {
        throw new AppError('Legacy QR has ambiguous physical-printer aliases.', 409);
      }
      const allBindingRows = await tx.$queryRawUnsafe(
        'SELECT status FROM "LegacyPrinterQrBinding" WHERE "printerQrId" = $1 FOR UPDATE',
        lockedQr.id
      );
      if (allBindingRows.length && allBindingRows[0].status !== 'ACTIVE') {
        throw new AppError('Legacy QR alias is not active. Replace the QR before reuse.', 410);
      }
      if (aliasRows.length === 1) {
        if (!isMultiPrinterDispatchEnabled()) {
          throw new AppError('Legacy physical-printer QR aliases are locked until per-printer Agent dispatch is enabled.', 503);
        }
        const binding = aliasRows[0];
        const deviceRows = await tx.$queryRawUnsafe(
          'SELECT * FROM "PrinterDevice" WHERE id = $1 FOR UPDATE',
          binding.printerDeviceId
        );
        const device = deviceRows[0];
        const { validateLegacyQrAlias } = require('./legacyPrinterQrBinding.service');
        legacyAliasDevice = validateLegacyQrAlias({ qr: lockedQr, binding, device });
        lockedQr.printer_device_id = device.id;
        lockedQr.printer_device_machine_id = device.machineId;
        lockedQr.printer_device_display_name = device.displayName;
        lockedQr.printer_device_model = device.printerModel;
        lockedQr.printer_device_windows_printer_name = device.windowsPrinterName;
        lockedQr.printer_device_status = device.status;
        lockedQr.printer_device_approved_at = device.approvedAt;
        lockedQr.printer_device_is_default = device.isDefault;
      }
    }

    // Create a brand new ephemeral customer session inside transaction
    const sessionCode = crypto.randomBytes(6).toString('hex');
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000); // 60 mins
    const sessionPaymentMode = lockedQr.machine_payment_mode || DEFAULT_PAYMENT_MODE;

    const createdSession = await tx.session.create({
      data: {
        code: sessionCode,
        machineId: lockedQr.machine_id,
        printerQrId: lockedQr.id,
        // Historic Phase 1 placeholder rows preserve Machine-level QR behavior.
        printerDeviceId: legacyAliasDevice ? legacyAliasDevice.id : (legacyPlaceholderDevice ? null : (lockedQr.printerDeviceId || null)),
        status: 'WAITING_FOR_MOBILE',
        paymentMode: sessionPaymentMode,
        expiresAt
      }
    });

    return { qr: lockedQr, session: createdSession };
  }, { maxWait: 10000, timeout: 10000 });

  const effectivePaymentMode = session.paymentMode || qr.machine_payment_mode || DEFAULT_PAYMENT_MODE;

  // Mint signed JWT session token
  const sessionToken = jwt.sign(
    {
      sessionId: session.code,
      machineId: qr.machine_id,
      ...(session.printerDeviceId ? { printerDeviceId: session.printerDeviceId } : {}),
      paymentMode: effectivePaymentMode,
      type: 'session',
      role: 'mobile'
    },
    process.env.JWT_SECRET,
    { expiresIn: '1h' }
  );

  const rawProfile = await getPricingProfile(qr.machine_id);
  const pricingProfile = serializePublicPricingProfile(rawProfile);
  const { env: cashfreeEnv } = resolveCashfreeEnv();

  const availability = session.printerDeviceId
    ? await getPrinterDeviceAvailability(qr.machine_id, session.printerDeviceId, prisma)
    : await getMachineAvailability(qr.machine_id, prisma);
  const isReady = availability ? availability.isReady : false;
  const hardwareStatus = availability ? availability.status : 'UNKNOWN';
  const statusMessage = availability ? availability.statusMessage : 'Printer Status Unavailable';

  logger.info(`Customer scanned QR [${qr.publicCode}]; created fresh session [${session.code}] bound to printer [${qr.machine_id}] (Status: ${hardwareStatus}, PaymentMode: ${effectivePaymentMode})`);

  return {
    success: true,
    sessionCode: session.code,
    sessionToken,
    expiresAt: session.expiresAt,
    paymentMode: effectivePaymentMode,
    cashfreeEnv: cashfreeEnv || 'sandbox',
    pricingProfile,
    enableDemoPayment: effectivePaymentMode === 'DEMO_SIMULATION' && isDemoPaymentPermitted(),
    demoAccessCodeRequired: effectivePaymentMode === 'DEMO_SIMULATION' && isDemoPaymentPermitted() && isDemoAccessCodeRequired(),
    printer: {
      name: session.printerDeviceId ? (qr.printer_device_display_name || availability?.name || qr.machine_name) : (qr.printer_device_display_name && !isLegacyPlaceholderDevice({
        isDefault: qr.printer_device_is_default,
        status: qr.printer_device_status,
        approvedAt: qr.printer_device_approved_at,
        windowsPrinterName: qr.printer_device_windows_printer_name
      }) ? qr.printer_device_display_name : (qr.machine_name || availability?.name)),
      model: qr.printer_device_model || qr.machine_printer_model || availability?.printerModel || 'Unknown',
      location: qr.machine_location || availability?.location || 'Front Desk',
      isOnline: isReady,
      hardwareStatus,
      statusMessage,
      agentOnline: availability ? availability.agentOnline : false,
      paperStatus: availability ? availability.paperStatus : 'UNKNOWN',
      tonerStatus: availability ? availability.tonerStatus : 'UNKNOWN',
      jamStatus: availability ? availability.jamStatus : false
    }
  };
};

/**
 * Public metadata lookup for landing splash before session creation.
 * Excludes sensitive keys, secrets, and internal IDs.
 * Defensive Check: Fails closed (400) if QR is unbound.
 */
const getPublicPrinterQrInfo = async (publicCode) => {
  if (!publicCode || typeof publicCode !== 'string') {
    throw new AppError('publicCode is required', 400);
  }

  const qr = await prisma.printerQr.findUnique({
    where: { publicCode: publicCode.trim() },
    include: {
      machine: {
        select: { id: true, name: true, location: true, status: true, printerModel: true, paymentMode: true }
      },
      printerDevice: {
        select: {
          id: true,
          machineId: true,
          displayName: true,
          printerModel: true,
          windowsPrinterName: true,
          status: true,
          approvedAt: true,
          isDefault: true,
          healthStatus: true,
          lastTelemetryAt: true
        }
      },
      legacyQrBindings: {
        include: {
          printerDevice: {
            select: { id: true, machineId: true, displayName: true, printerModel: true, windowsPrinterName: true, status: true, approvedAt: true, isDefault: true, healthStatus: true, lastTelemetryAt: true }
          }
        }
      }
    }
  });

  if (!qr) {
    throw new AppError('Unrecognized printer QR code', 404);
  }

  if (qr.status === 'REVOKED' || qr.status === 'REPLACED') {
    throw new AppError(`This printer QR code has been ${qr.status.toLowerCase()}. Please scan the updated QR flyer on the printer counter.`, 410);
  }
  if (!qr.machineId || !qr.machine) {
    throw new AppError('This QR code is not bound to a registered printer.', 400);
  }
  const legacyPlaceholderDevice = qr.printerDeviceId && isLegacyPlaceholderDevice(qr.printerDevice);
  if (qr.printerDeviceId && (!qr.printerDevice || qr.printerDevice.machineId !== qr.machineId)) {
    throw new AppError('This QR code references an invalid physical printer mapping.', 403);
  }
  if (qr.printerDeviceId && !legacyPlaceholderDevice && !isMultiPrinterDispatchEnabled()) {
    throw new AppError('This physical printer QR is not active yet. Please contact shop staff.', 503);
  }
  if (qr.printerDeviceId && !legacyPlaceholderDevice) {
    if (
      qr.printerDevice.machineId !== qr.machineId ||
      qr.printerDevice.status !== 'ACTIVE' ||
      !qr.printerDevice.approvedAt ||
      !qr.printerDevice.windowsPrinterName
    ) {
      throw new AppError('This physical printer is no longer approved or active.', 403);
    }
  }

  let effectiveDevice = qr.printerDevice && !legacyPlaceholderDevice ? qr.printerDevice : null;
  const bindings = qr.legacyQrBindings || [];
  if (bindings.length > 1) throw new AppError('Legacy QR has ambiguous physical-printer aliases.', 409);
  if (bindings.length === 1) {
    const binding = bindings[0];
    if (binding.status !== 'ACTIVE') throw new AppError('Legacy QR alias is not active. Replace the QR before reuse.', 410);
    if (!isMultiPrinterDispatchEnabled()) throw new AppError('Legacy physical-printer QR aliases are locked until per-printer Agent dispatch is enabled.', 503);
    const { validateLegacyQrAlias } = require('./legacyPrinterQrBinding.service');
    effectiveDevice = validateLegacyQrAlias({ qr: { id: qr.id, machineId: qr.machineId, status: qr.status, printerDeviceId: qr.printerDeviceId, printerDevice: qr.printerDevice }, binding, device: binding.printerDevice });
  }

  const rawProfile = await getPricingProfile(qr.machine.id);
  const pricingProfile = serializePublicPricingProfile(rawProfile);
  const { env: cashfreeEnv } = resolveCashfreeEnv();

  const availability = effectiveDevice
    ? await getPrinterDeviceAvailability(qr.machine.id, effectiveDevice.id, prisma)
    : await getMachineAvailability(qr.machine.id, prisma);
  let isReady = availability ? availability.isReady : false;
  let hardwareStatus = availability ? availability.status : 'UNKNOWN';
  let statusMessage = availability ? availability.statusMessage : 'Printer Status Unavailable';
  let lastTelemetryAt = null;

  if (effectiveDevice) {
    lastTelemetryAt = effectiveDevice.lastTelemetryAt ? effectiveDevice.lastTelemetryAt.toISOString() : null;
    const devHealth = effectiveDevice.healthStatus || 'UNKNOWN';
    if (!availability || !availability.agentOnline) {
      hardwareStatus = 'AGENT_OFFLINE';
      isReady = false;
      statusMessage = 'Printer Agent Offline';
    } else if (devHealth === 'ONLINE') {
      hardwareStatus = 'ONLINE';
      isReady = true;
      statusMessage = 'Printer Ready';
    } else if (devHealth === 'PAPER_OUT') {
      hardwareStatus = 'PAPER_OUT';
      isReady = false;
      statusMessage = 'Out of Paper';
    } else if (devHealth === 'JAMMED') {
      hardwareStatus = 'JAMMED';
      isReady = false;
      statusMessage = 'Paper Jam';
    } else if (devHealth === 'OFFLINE') {
      hardwareStatus = 'OFFLINE';
      isReady = false;
      statusMessage = 'Physical Printer Offline';
    } else {
      hardwareStatus = 'ERROR';
      isReady = false;
      statusMessage = 'Printer Error';
    }
  }

  return {
    success: true,
    status: qr.status,
    label: qr.label,
    paymentMode: qr.machine.paymentMode || DEFAULT_PAYMENT_MODE,
    cashfreeEnv: cashfreeEnv || 'sandbox',
    pricingProfile,
    printer: {
      name: effectiveDevice?.displayName || qr.machine.name,
      model: effectiveDevice?.printerModel || qr.machine.printerModel || 'Unknown',
      location: qr.machine.location,
      isOnline: isReady,
      hardwareStatus,
      statusMessage,
      lastTelemetryAt,
      deviceHealth: effectiveDevice ? effectiveDevice.healthStatus : null,
      printerDeviceId: effectiveDevice ? effectiveDevice.id : null,
      agentOnline: availability ? availability.agentOnline : false,
      paperStatus: availability ? availability.paperStatus : 'UNKNOWN',
      tonerStatus: availability ? availability.tonerStatus : 'UNKNOWN',
      jamStatus: availability ? availability.jamStatus : false
    }
  };
};

module.exports = {
  getPublicQrUrl,
  generateSecurePublicCode,
  generatePrinterQr,
  generatePrinterDeviceQr,
  listPrinterQrs,
  getPrinterQrById,
  revokePrinterQr,
  replacePrinterQr,
  resolvePrinterQr,
  getPublicPrinterQrInfo,
  verifyMachineAccess,
  verifyPrinterDeviceAccess
};
