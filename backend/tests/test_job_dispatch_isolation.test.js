process.env.NODE_ENV = 'test';
process.env.QUEUE_REDIS_REQUIRED = 'false';

jest.mock('../src/utils/prisma', () => ({
  printJob: { findUnique: jest.fn(), updateMany: jest.fn() },
  printHistory: { create: jest.fn() },
  refund: { findFirst: jest.fn(), create: jest.fn() },
  reconciliationRecord: { findFirst: jest.fn(), create: jest.fn() }
}));
jest.mock('../src/services/redisClient', () => ({ connection: null }));
jest.mock('../src/utils/stateMachine', () => ({ isValidJobTransition: jest.fn(() => true) }));
jest.mock('../src/modules/payments/payments.service', () => ({ refundPayment: jest.fn() }));

const prisma = require('../src/utils/prisma');
const queueService = require('../src/services/queueService');

describe('test PrintJob physical dispatch isolation', () => {
  beforeEach(() => jest.clearAllMocks());

  test('fails closed before claiming or emitting a test job to any physical printer', async () => {
    const testJob = {
      id: 'test-job-db-id',
      shortId: 'TESTJOB01',
      isTest: true,
      status: 'WAITING',
      machineId: 'staging-machine',
      printerDeviceId: 'staging-printer-device',
      printerWindowsQueueName: 'Epson L6460',
      document: { filename: 'test-document.pdf', originalName: 'test-document.pdf' },
      printerDevice: { id: 'staging-printer-device', machineId: 'staging-machine', status: 'ACTIVE' },
      payment: { status: 'SUCCESS' }
    };
    prisma.printJob.findUnique.mockResolvedValue(testJob);

    await queueService.processJob(testJob.shortId);

    expect(prisma.printJob.findUnique).toHaveBeenCalledTimes(1);
    expect(prisma.printJob.updateMany).not.toHaveBeenCalled();
    expect(prisma.printHistory.create).not.toHaveBeenCalled();
    expect(prisma.refundPayment).toBeUndefined();
  });
});
