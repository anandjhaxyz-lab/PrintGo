const {
  readOnlyGuard,
  isAllowedStagingTestMachineCreation,
  STAGING_TEST_MACHINE_CREATION_BRANCH
} = require('../src/middlewares/readOnlyGuard');
const { STAGING_SERVICE_ID, STAGING_SERVICE_NAME } = require('../src/utils/demoPaymentGuard');

describe('readOnlyGuard - exact PR79 staging test machine creation', () => {
  const originalEnv = { ...process.env };
  const validBody = {
    name: 'PR79-STAGING-SOAK',
    location: 'Staging Test Environment'
  };
  const makeReq = (overrides = {}) => ({
    method: 'POST',
    url: '/api/machines',
    path: '/api/machines',
    originalUrl: '/api/machines',
    baseUrl: '',
    user: { id: 'superadmin-test-id', role: 'SUPERADMIN' },
    body: { ...validBody },
    ...overrides
  });
  const makeRes = () => ({
    status: jest.fn(function (code) { this.code = code; return this; }),
    json: jest.fn(function (body) { this.body = body; return this; })
  });

  beforeEach(() => {
    process.env = { ...originalEnv };
    process.env.ADMIN_READ_ONLY = 'true';
    process.env.APP_ENV = 'staging';
    process.env.RENDER = 'true';
    process.env.RENDER_SERVICE_ID = STAGING_SERVICE_ID;
    process.env.RENDER_SERVICE_NAME = STAGING_SERVICE_NAME;
    process.env.RENDER_GIT_BRANCH = STAGING_TEST_MACHINE_CREATION_BRANCH;
    process.env.STAGING_TEST_MACHINE_CREATION_ENABLED = 'true';
  });

  afterAll(() => { process.env = originalEnv; });

  test('allows only the exact PR79 staging machine request for authenticated Superadmin', () => {
    const req = makeReq();
    expect(isAllowedStagingTestMachineCreation(req)).toBe(true);
    const res = makeRes();
    const next = jest.fn();
    readOnlyGuard(req, res, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
  });

  test.each([
    ['wrong APP_ENV', 'APP_ENV', 'production'],
    ['wrong Render service ID', 'RENDER_SERVICE_ID', 'srv-production'],
    ['wrong Render service name', 'RENDER_SERVICE_NAME', 'printgo-backend-production'],
    ['wrong branch', 'RENDER_GIT_BRANCH', 'feature/printgo-production-readiness'],
    ['feature flag disabled', 'STAGING_TEST_MACHINE_CREATION_ENABLED', 'false']
  ])('fails closed for %s', (_label, key, value) => {
    process.env[key] = value;
    const req = makeReq();
    expect(isAllowedStagingTestMachineCreation(req)).toBe(false);
    const res = makeRes();
    const next = jest.fn();
    readOnlyGuard(req, res, next);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });

  test.each([
    ['non-Superadmin role', { user: { id: 'u1', role: 'FRANCHISEE' } }],
    ['missing user identity', { user: { role: 'SUPERADMIN' } }],
    ['wrong machine name', { body: { ...validBody, name: 'OTHER-MACHINE' } }],
    ['wrong location', { body: { ...validBody, location: 'S3K' } }],
    ['extra body property', { body: { ...validBody, companyId: 'company-1' } }],
    ['missing location', { body: { name: validBody.name } }],
    ['wrong method', { method: 'PUT' }],
    ['different route', { path: '/api/machines/abc', originalUrl: '/api/machines/abc', url: '/api/machines/abc' }],
    ['array body', { body: [validBody] }]
  ])('blocks %s', (_label, overrides) => {
    const req = makeReq(overrides);
    expect(isAllowedStagingTestMachineCreation(req)).toBe(false);
    const res = makeRes();
    const next = jest.fn();
    readOnlyGuard(req, res, next);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });

  test('keeps unrelated machine mutations blocked under read-only mode', () => {
    const req = makeReq({
      method: 'PUT',
      path: '/api/machines/some-id',
      originalUrl: '/api/machines/some-id',
      url: '/api/machines/some-id'
    });
    const res = makeRes();
    const next = jest.fn();
    readOnlyGuard(req, res, next);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });
});
