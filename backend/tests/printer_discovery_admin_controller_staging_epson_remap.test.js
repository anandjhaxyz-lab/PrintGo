jest.mock('../src/utils/prisma', () => ({}));
jest.mock('../src/services/printerDiscovery.service', () => ({}));
jest.mock('../src/services/printerQr.service', () => ({}));
jest.mock('../src/services/printerDeviceAdmin.service', () => ({
  remapPrinterDevice: jest.fn()
}));
jest.mock('../src/services/printerAgentProtocol.service', () => ({
  pushPrinterDeviceRegistrySync: jest.fn()
}));
jest.mock('../src/utils/multiPrinterDispatchPolicy', () => ({
  isMultiPrinterDispatchEnabled: jest.fn()
}));
jest.mock('../src/middlewares/readOnlyGuard', () => ({
  isAllowedStagingEpsonRemap: jest.fn()
}));

const printerDeviceAdminService = require('../src/services/printerDeviceAdmin.service');
const { isAllowedStagingEpsonRemap } = require('../src/middlewares/readOnlyGuard');
const { remapPrinterDevice } = require('../src/modules/admin/printerDiscovery.admin.controller');

describe('printer discovery admin controller Epson remap gate', () => {
  const req = () => ({
    params: { id: '619665e1-3c64-44eb-8f57-cb8c3c895e9b' },
    body: { discoveryId: 'discovery-fresh', reason: 'Verified Epson network queue mapping' },
    user: { id: 'admin-1', role: 'SUPERADMIN' },
    app: { get: jest.fn(() => null) },
    logger: {}
  });
  const res = () => ({
    status: jest.fn(function (code) { this.statusCode = code; return this; }),
    json: jest.fn(function (body) { this.body = body; return this; })
  });

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.ADMIN_READ_ONLY = 'false';
  });

  test('rejects remap at controller level when flag/scope helper denies it, even outside global read-only mode', async () => {
    isAllowedStagingEpsonRemap.mockReturnValue(false);
    const request = req();
    const response = res();
    const next = jest.fn();

    await remapPrinterDevice(request, response, next);

    expect(isAllowedStagingEpsonRemap).toHaveBeenCalledWith(request);
    expect(response.status).toHaveBeenCalledWith(403);
    expect(response.body.success).toBe(false);
    expect(printerDeviceAdminService.remapPrinterDevice).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
  });

  test('runs service only after the exact Staging gate authorizes the request', async () => {
    isAllowedStagingEpsonRemap.mockReturnValue(true);
    printerDeviceAdminService.remapPrinterDevice.mockResolvedValue({
      device: { id: '619665e1-3c64-44eb-8f57-cb8c3c895e9b', machineId: 'machine-staging' },
      previousWindowsPrinterName: 'EPSON L6460 Series'
    });
    const request = req();
    const response = res();

    await remapPrinterDevice(request, response, jest.fn());

    expect(printerDeviceAdminService.remapPrinterDevice).toHaveBeenCalledWith(
      request.params.id, request.body, request.user, expect.any(Object)
    );
    expect(response.status).toHaveBeenCalledWith(200);
    expect(response.body.success).toBe(true);
  });
});