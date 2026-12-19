const queueService = require('../src/services/queueService');

describe('Admin diagnostic print durable queue verification', () => {
  afterEach(() => queueService._setQueueForTesting(null, false));

  test('enqueues once with deterministic ID and verifies waiting state', async () => {
    const queueJob = { data: { shortId: 'diag-001' }, getState: jest.fn().mockResolvedValue('waiting') };
    const queue = { getJob: jest.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(queueJob), add: jest.fn().mockResolvedValue({}) };
    queueService._setQueueForTesting(queue, true);
    const result = await queueService.enqueueTestPrintWithVerification('diag-001');
    expect(queue.add).toHaveBeenCalledWith('printJob', { shortId: 'diag-001' }, expect.objectContaining({ jobId: 'print_diag-001', attempts: 1, removeOnComplete: true, removeOnFail: false }));
    expect(result).toMatchObject({ outcome: 'ENQUEUED', dispatchState: 'QUEUED', queueState: 'waiting' });
  });

  test('does not add a duplicate when deterministic queue item already exists', async () => {
    const queueJob = { data: { shortId: 'diag-002' }, getState: jest.fn().mockResolvedValue('active') };
    const queue = { getJob: jest.fn().mockResolvedValue(queueJob), add: jest.fn() };
    queueService._setQueueForTesting(queue, true);
    const result = await queueService.enqueueTestPrintWithVerification('diag-002');
    expect(queue.add).not.toHaveBeenCalled();
    expect(result).toMatchObject({ outcome: 'ALREADY_QUEUED', dispatchState: 'ACTIVE' });
  });

  test('refuses mismatched queue payload', async () => {
    const queueJob = { data: { shortId: 'other-job' }, getState: jest.fn() };
    const queue = { getJob: jest.fn().mockResolvedValue(queueJob), add: jest.fn() };
    queueService._setQueueForTesting(queue, true);
    const result = await queueService.enqueueTestPrintWithVerification('diag-003');
    expect(queue.add).not.toHaveBeenCalled();
    expect(result).toMatchObject({ outcome: 'AMBIGUOUS', dispatchState: 'QUEUE_JOB_MISMATCH', retryable: false });
  });

  test('fails closed when durable Redis queue is unavailable', async () => {
    queueService._setQueueForTesting(null, false);
    const result = await queueService.enqueueTestPrintWithVerification('diag-004');
    expect(result).toMatchObject({ outcome: 'QUEUE_UNAVAILABLE', retryable: true });
  });
});
