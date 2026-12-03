const {
  readOnlyGuard,
  isAllowedStagingManualCashReturn,
  STAGING_MANUAL_CASH_RETURN_GIT_BRANCH
} = require('../src/middlewares/readOnlyGuard');
const {
  STAGING_SERVICE_ID,
  STAGING_SERVICE_NAME
} = require('../src/utils/demoPaymentGuard');

describe('readOnlyGuard — exact staging manual cash-return gate', () => {
  const ENV_KEYS = [
    'ADMIN_READ_ONLY', 'APP_ENV', 'RENDER', 'RENDER_SERVICE_ID',
    'RENDER_SERVICE_NAME', 'RENDER_GIT_BRANCH',
    'STAGING_MANUAL_CASH_RETURN_ENABLED'
  ];
  const saved = {};

  beforeAll(() => {
    for (const key of ENV_KEYS) saved[key] = process.env[key];
  });

  beforeEach(() => {
    process.env.ADMIN_READ_ONLY = 'true';
    process.env.APP_ENV = 'staging';
    process.env.RENDER = 'true';
    process.env.RENDER_SERVICE_ID = STAGING_SERVICE_ID;
    process.env.RENDER_SERVICE_NAME = STAGING_SERVICE_NAME;
    process.env.RENDER_GIT_BRANCH = STAGING_MANUAL_CASH_RETURN_GIT_BRANCH;
    process.env.STAGING_MANUAL_CASH_RETURN_ENABLED = 'true';
  });

  afterAll(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  const request = (overrides = {}) => ({
    method: 'POST',
    originalUrl: '/api/admin/jobs/1070ddbb/confirm-cash-return',
    path: '/api/admin/jobs/1070ddbb/confirm-cash-return',
    user: { id: 'superadmin-1', role: 'SUPERADMIN' },
    body: {
      amount: 2,
      cashReturned: true,
      reason: 'Customer confirmed physical cash received at counter.'
    },
    ...overrides
  });

  const invokeGuard = (req) => {
    const res = {
      statusCode: 200,
      payload: null,
      status(code) { this.statusCode = code; return this; },
      json(payload) { this.payload = payload; return this; }
    };
    const next = jest.fn();
    readOnlyGuard(req, res, next);
    return { res, next };
  };

  test('permits only the exact Superadmin physical cash-return route on the staging Render service', () => {
    const req = request();
    expect(isAllowedStagingManualCashReturn(req)).toBe(true);
    const { res, next } = invokeGuard(req);
    expect(next).toHaveBeenCalledTimes(1);
    expect(res.statusCode).toBe(200);
  });

  test.each([
    ['production app env', { APP_ENV: 'production' }],
    ['missing app env', { APP_ENV: undefined }],
    ['non-Render', { RENDER: 'false' }],
    ['wrong service id', { RENDER_SERVICE_ID: 'srv-production' }],
    ['wrong service name', { RENDER_SERVICE_NAME: 'printgo-backend-production' }],
    ['wrong branch', { RENDER_GIT_BRANCH: 'fix/p1-production-blockers' }],
    ['flag disabled', { STAGING_MANUAL_CASH_RETURN_ENABLED: 'false' }],
    ['missing feature flag', { STAGING_MANUAL_CASH_RETURN_ENABLED: undefined }]
  ])('blocks when staging identity gate fails: %s', (_label, env) => {
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    const { res, next } = invokeGuard(request());
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(403);
  });

  test.each([
    ['non-Superadmin', { user: { id: 'staff-1', role: 'STAFF' } }],
    ['missing actor id', { user: { role: 'SUPERADMIN' } }],
    ['wrong HTTP method', { method: 'PUT' }],
    ['lookalike path', { originalUrl: '/api/admin/jobs/1070ddbb/confirm-cash-return-extra' }],
    ['extra path segment', { originalUrl: '/api/admin/jobs/1070ddbb/confirm-cash-return/extra' }],
    ['cash not confirmed', { body: { amount: 2, cashReturned: false, reason: 'No cash returned to customer.' } }],
    ['zero amount', { body: { amount: 0, cashReturned: true, reason: 'Customer confirmed cash return.' } }],
    ['invalid amount', { body: { amount: 'not-money', cashReturned: true, reason: 'Customer confirmed cash return.' } }],
    ['short note', { body: { amount: 2, cashReturned: true, reason: 'returned' } }],
    ['unexpected body key', { body: { amount: 2, cashReturned: true, reason: 'Customer confirmed physical cash returned.', paymentStatus: 'REFUNDED' } }]
  ])('blocks invalid request: %s', (_label, overrides) => {
    const { res, next } = invokeGuard(request(overrides));
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(403);
  });

  test('the dedicated route does not authorize the general machine payment-mode mutation', () => {
    const req = {
      method: 'PUT',
      originalUrl: '/api/machines/machine-1/payment-mode',
      path: '/api/machines/machine-1/payment-mode',
      user: { id: 'superadmin-1', role: 'SUPERADMIN' },
      body: { paymentMode: 'CASH_AT_COUNTER' }
    };
    const { res, next } = invokeGuard(req);
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(403);
  });
});
