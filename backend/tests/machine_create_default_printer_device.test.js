const { randomUUID } = require('crypto');

describe('Machine provisioning creates a safe default PrinterDevice', () => {
  test('creates Machine and DISCOVERY_REQUIRED default PrinterDevice atomically', async () => {
    jest.resetModules();

    const createdMachine = {
      id: randomUUID(),
      name: 'New Shop Printer',
      location: 'Front Desk',
      status: 'INACTIVE',
      lastOnline: null,
      company: null
    };
    const createdDevice = {
      id: randomUUID(),
      machineId: createdMachine.id,
      displayName: 'New Shop Printer - Default Printer',
      status: 'DISCOVERY_REQUIRED',
      healthStatus: 'UNKNOWN',
      isDefault: true,
      sortOrder: 0,
      windowsPrinterName: null
    };

    const tx = {
      machine: { create: jest.fn().mockResolvedValue(createdMachine) },
      printerDevice: { create: jest.fn().mockResolvedValue(createdDevice) }
    };
    const prisma = {
      $transaction: jest.fn(async (callback) => callback(tx))
    };

    jest.doMock('../src/utils/prisma', () => prisma);
    const service = require('../src/modules/machines/machines.service');

    const result = await service.createMachine({
      name: createdMachine.name,
      location: createdMachine.location,
      companyId: null
    });

    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(tx.machine.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        name: createdMachine.name,
        location: createdMachine.location,
        status: 'INACTIVE'
      }),
      include: { company: true }
    }));
    expect(tx.printerDevice.create).toHaveBeenCalledWith({
      data: {
        machineId: createdMachine.id,
        displayName: 'New Shop Printer - Default Printer',
        printerModel: null,
        connectionType: null,
        status: 'DISCOVERY_REQUIRED',
        healthStatus: 'UNKNOWN',
        isDefault: true,
        sortOrder: 0
      }
    });
    expect(result.printerDevices).toEqual([createdDevice]);
    expect(result.isOnline).toBe(false);
  });

  test('does not leave a Machine committed when default PrinterDevice creation fails', async () => {
    jest.resetModules();

    const tx = {
      machine: { create: jest.fn().mockResolvedValue({ id: randomUUID(), name: 'Atomic Shop', lastOnline: null }) },
      printerDevice: { create: jest.fn().mockRejectedValue(new Error('device insert failed')) }
    };
    const prisma = {
      $transaction: jest.fn(async (callback) => callback(tx))
    };

    jest.doMock('../src/utils/prisma', () => prisma);
    const service = require('../src/modules/machines/machines.service');

    await expect(service.createMachine({ name: 'Atomic Shop' })).rejects.toThrow('device insert failed');
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
  });
});
