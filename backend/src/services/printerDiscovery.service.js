const AppError = require('../utils/AppError');
const { ONLINE_HEARTBEAT_WINDOW_MS } = require('./printerAvailability.service');

const MAX_PRINTER_DEVICES_PER_MACHINE = 10;
const DISCOVERY_MAX_AGE_MS = 24 * 60 * 60 * 1000;

const toNullableString = (value) => (
  value === null || value === undefined ? null : String(value)
);

const recordPrinterDiscoveryInventory = async (prisma, machineId, discoveredPrinters, now = new Date()) => {
  if (!prisma?.$transaction || !machineId || !Array.isArray(discoveredPrinters)) {
    throw new Error('A database transaction, authenticated Machine and normalized inventory are required.');
  }

  const normalizedInventory = discoveredPrinters.map((printer) => {
    const windowsPrinterName = String(printer.windowsPrinterName || '').trim();
    const queueNameKey = windowsPrinterName.toLowerCase();
    if (!windowsPrinterName || !queueNameKey) throw new Error('A discovered Windows queue must have a non-empty exact name.');
    return { printer, windowsPrinterName, queueNameKey };
  });
  const currentQueueKeys = normalizedInventory.map(({ queueNameKey }) => queueNameKey);

  return prisma.$transaction(async (tx) => {
    const upserts = await Promise.all(normalizedInventory.map(({ printer, windowsPrinterName, queueNameKey }) => {
      const metadata = {
        windowsPrinterName,
        queueNameKey,
        driverName: printer.driverName || null,
        portName: printer.portName || null,
        connectionType: printer.connectionType || 'Unknown',
        printerStatus: toNullableString(printer.printerStatus),
        detectedErrorState: toNullableString(printer.detectedErrorState),
        workOffline: printer.workOffline ?? null,
        shared: printer.shared ?? null,
        network: printer.network ?? null,
        isDefault: printer.isDefault === true,
        lastSeenAt: now
      };

      return tx.printerDiscovery.upsert({
        where: { machineId_queueNameKey: { machineId, queueNameKey } },
        create: { machineId, ...metadata, reviewStatus: 'DISCOVERED' },
        // Preserve Admin review and approval link across later Agent reports.
        update: metadata
      });
    }));

    // A non-empty authenticated inventory is the only safe basis for marking
    // absent queues stale. Empty reports may be transient/partial and must not
    // hide every pending approval. Reappearing STALE queues become reviewable
    // again; APPROVED rows and their PrinterDevice links are never changed.
    if (currentQueueKeys.length > 0) {
      await tx.printerDiscovery.updateMany({
        where: { machineId, queueNameKey: { in: currentQueueKeys }, reviewStatus: 'STALE' },
        data: { reviewStatus: 'DISCOVERED' }
      });
      await tx.printerDiscovery.updateMany({
        where: { machineId, reviewStatus: 'DISCOVERED', queueNameKey: { notIn: currentQueueKeys } },
        data: { reviewStatus: 'STALE' }
      });
    }

    return upserts;
  });
};

const listPrinterDiscoveries = async (user, query = {}, prisma) => {
  const parsedLimit = Number(query.limit);
  const take = Number.isInteger(parsedLimit) && parsedLimit > 0 ? Math.min(parsedLimit, 100) : 100;
  const where = { reviewStatus: 'DISCOVERED' };

  if (query.machineId) where.machineId = String(query.machineId);
  if (user && user.role !== 'SUPERADMIN') {
    if (!user.companyId) return { discoveries: [], total: 0 };
    where.machine = { companyId: user.companyId };
  }

  const [discoveries, total] = await Promise.all([
    prisma.printerDiscovery.findMany({
      where,
      take,
      include: { machine: { select: { id: true, name: true, location: true, status: true, companyId: true } } },
      orderBy: [{ lastSeenAt: 'desc' }, { windowsPrinterName: 'asc' }]
    }),
    prisma.printerDiscovery.count({ where })
  ]);
  return { discoveries, total };
};

const listApprovedPrinterDevices = async (user, query = {}, prisma) => {
  const parsedLimit = Number(query.limit);
  const take = Number.isInteger(parsedLimit) && parsedLimit > 0 ? Math.min(parsedLimit, 100) : 100;
  const where = {
    status: { in: ['ACTIVE', 'DISABLED', 'MAINTENANCE'] },
    approvedAt: { not: null },
    windowsPrinterName: { not: null }
  };

  if (query.machineId) where.machineId = String(query.machineId);
  if (user && user.role !== 'SUPERADMIN') {
    if (!user.companyId) return { devices: [], total: 0 };
    where.machine = { companyId: user.companyId };
  }

  const [devices, total] = await Promise.all([
    prisma.printerDevice.findMany({
      where,
      take,
      include: {
        machine: { select: { id: true, name: true, location: true, companyId: true } },
        printerQrs: {
          where: { status: 'ACTIVE' },
          take: 1,
          orderBy: { createdAt: 'desc' },
          select: { id: true, publicCode: true, label: true, status: true, createdAt: true }
        },
        dispatchLease: {
          select: { jobShortId: true, expiresAt: true, releasedAt: true }
        }
      },
      orderBy: [{ machineId: 'asc' }, { sortOrder: 'asc' }, { displayName: 'asc' }]
    }),
    prisma.printerDevice.count({ where })
  ]);

  return {
    devices: devices.map((device) => ({
      ...device,
      activeQr: device.printerQrs?.[0] || null,
      dispatchLease: device.dispatchLease &&
        !device.dispatchLease.releasedAt &&
        device.dispatchLease.expiresAt > new Date()
        ? {
            jobShortId: device.dispatchLease.jobShortId,
            expiresAt: device.dispatchLease.expiresAt
          }
        : null,
      printerQrs: undefined
    })),
    total
  };
};

const approvePrinterDiscovery = async (discoveryId, data = {}, user, prisma) => {
  if (!user || !['SUPERADMIN', 'FRANCHISEE'].includes(user.role)) {
    throw new AppError('Only an authorized Admin can approve a discovered printer.', 403);
  }

  return prisma.$transaction(async (tx) => {
    const discoveryReference = await tx.printerDiscovery.findUnique({
      where: { id: discoveryId },
      select: { machineId: true }
    });
    if (!discoveryReference) throw new AppError('Printer discovery record not found.', 404);

    // Admin printer mutations take the Machine lock first so concurrent
    // approval/remap flows cannot deadlock while changing queue assignments.
    await tx.$queryRaw`SELECT "id" FROM "Machine" WHERE "id" = ${discoveryReference.machineId} FOR UPDATE`;
    await tx.$queryRaw`SELECT "id" FROM "PrinterDiscovery" WHERE "id" = ${discoveryId} FOR UPDATE`;
    const discovery = await tx.printerDiscovery.findUnique({
      where: { id: discoveryId },
      include: { machine: { select: { id: true, name: true, status: true, companyId: true, lastOnline: true } } }
    });

    if (!discovery || !discovery.machine) throw new AppError('Printer discovery record not found.', 404);
    if (user.role !== 'SUPERADMIN') {
      if (!user.companyId || !discovery.machine.companyId || discovery.machine.companyId !== user.companyId) {
        throw new AppError('Access denied: this printer discovery belongs to another company.', 403);
      }
    }

    if (discovery.reviewStatus === 'APPROVED' && discovery.approvedPrinterDeviceId) {
      const existingApproved = await tx.printerDevice.findUnique({ where: { id: discovery.approvedPrinterDeviceId } });
      if (existingApproved) return { device: existingApproved, alreadyApproved: true };
    }
    if (discovery.reviewStatus !== 'DISCOVERED') throw new AppError('This discovery has already been reviewed.', 409);
    if (discovery.machine.status === 'SUSPENDED') {
      throw new AppError('A suspended Machine cannot approve a discovered printer.', 409);
    }

    // New Machines start INACTIVE and activation requires an approved exact
    // physical queue. Approval therefore hinges on a fresh authenticated
    // Agent heartbeat, not on the Machine already being ACTIVE.
    const lastOnlineMs = discovery.machine.lastOnline
      ? new Date(discovery.machine.lastOnline).getTime()
      : NaN;
    const heartbeatAgeMs = Date.now() - lastOnlineMs;
    if (!Number.isFinite(lastOnlineMs)
      || heartbeatAgeMs < 0
      || heartbeatAgeMs > ONLINE_HEARTBEAT_WINDOW_MS) {
      throw new AppError(
        'A fresh authenticated Printer Agent heartbeat (within 90 seconds) is required before a discovered printer can be approved.',
        409
      );
    }

    const lastSeenAt = new Date(discovery.lastSeenAt).getTime();
    if (!Number.isFinite(lastSeenAt) || Date.now() - lastSeenAt > DISCOVERY_MAX_AGE_MS) {
      throw new AppError('This discovery is stale. Reconnect the Agent and refresh discovery before approval.', 409);
    }

    const displayName = data.displayName === undefined || data.displayName === null
      ? discovery.windowsPrinterName
      : (typeof data.displayName === 'string' ? data.displayName.trim() : '');
    if (!displayName || displayName.length > 120 || /[\u0000-\u001f\u007f]/.test(displayName)) {
      throw new AppError('displayName must be a non-empty label of at most 120 characters.', 400);
    }

    // Machine row is already locked before locking this discovery record.

    const mappedQueue = await tx.printerDevice.findFirst({
      where: {
        machineId: discovery.machineId,
        windowsPrinterName: { equals: discovery.windowsPrinterName, mode: 'insensitive' }
      }
    });
    if (mappedQueue) {
      throw new AppError('This Windows queue is already mapped to a PrinterDevice. Review that device instead of creating a duplicate.', 409);
    }

    const deviceCount = await tx.printerDevice.count({
      where: { machineId: discovery.machineId, windowsPrinterName: { not: null } }
    });
    if (deviceCount >= MAX_PRINTER_DEVICES_PER_MACHINE) {
      throw new AppError(`A Machine can have at most ${MAX_PRINTER_DEVICES_PER_MACHINE} approved physical printers.`, 409);
    }

    const willBeDefault = Boolean(data.isDefault !== undefined ? data.isDefault : discovery.isDefault);
    const existingDefault = await tx.printerDevice.findFirst({
      where: { machineId: discovery.machineId, isDefault: true }
    });

    let effectiveIsDefault = willBeDefault;
    let previousDefaultDeviceId = null;

    if (effectiveIsDefault) {
      if (existingDefault) {
        previousDefaultDeviceId = existingDefault.id;
        await tx.printerDevice.update({
          where: { id: existingDefault.id },
          data: { isDefault: false }
        });
      }
    } else if (!existingDefault && deviceCount === 0) {
      effectiveIsDefault = true;
    }

    const device = await tx.printerDevice.create({
      data: {
        machineId: discovery.machineId,
        displayName,
        windowsPrinterName: discovery.windowsPrinterName,
        driverName: discovery.driverName,
        portName: discovery.portName,
        connectionType: discovery.connectionType,
        isDefault: effectiveIsDefault,
        status: 'ACTIVE',
        healthStatus: 'UNKNOWN',
        sortOrder: deviceCount,
        approvedAt: new Date(),
        approvedBy: user.id || user.email,
        lastDiscoveredAt: discovery.lastSeenAt
      }
    });

    if (previousDefaultDeviceId) {
      await tx.activityLog.create({
        data: {
          action: 'PRINTER_DEVICE_DEFAULT_TRANSFERRED',
          details: JSON.stringify({
            machineId: discovery.machineId,
            previousDefaultDeviceId,
            newDefaultDeviceId: device.id,
            windowsPrinterName: discovery.windowsPrinterName
          }),
          userId: user.id || null,
          machineId: discovery.machineId
        }
      });
    }

    await tx.printerDiscovery.update({
      where: { id: discovery.id },
      data: { reviewStatus: 'APPROVED', approvedPrinterDeviceId: device.id }
    });
    await tx.activityLog.create({
      data: {
        action: 'PRINTER_DEVICE_APPROVED',
        details: JSON.stringify({
          printerDeviceId: device.id,
          discoveryId: discovery.id,
          windowsPrinterName: discovery.windowsPrinterName,
          displayName
        }),
        userId: user.id || null,
        machineId: discovery.machineId
      }
    });

    return { device, alreadyApproved: false };
  });
};

module.exports = {
  MAX_PRINTER_DEVICES_PER_MACHINE,
  DISCOVERY_MAX_AGE_MS,
  recordPrinterDiscoveryInventory,
  listPrinterDiscoveries,
  listApprovedPrinterDevices,
  approvePrinterDiscovery
};
