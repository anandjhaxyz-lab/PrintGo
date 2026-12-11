const {
  readOnlyGuard,
  isAllowedStagingEpsonRemap,
  STAGING_EPSON_REMAP_DEVICE_ID,
  STAGING_EPSON_REMAP_GIT_BRANCH
} = require('../src/middlewares/readOnlyGuard');
const {
  STAGING_SERVICE_ID,
  STAGING_SERVICE_NAME
} = require('../src/utils/demoPaymentGuard');

describe('readOnlyGuard — exact staging Epson remap exception', () => {
  const originalEnv = { ...process.env };
  const path = `/api/admin/printer-devices/${STAGING_EPSON_REMAP_DEVICE_ID}/remap`;
  const validBody = { discoveryId: 'fresh-discovery-123', reason: 'Correct stale Epson USB port to live network queue' };
  const request = (method = 'POST', url = path, body = validBody, overrides = {}) => ({
    method, url, originalUrl: url, path: url.split('?')[0], baseUrl: '', body,
    user: { id: 'admin-user-1', role: 'SUPERADMIN' }, ...overrides
  });
  const response = () => ({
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
    process.env.RENDER_GIT_BRANCH = STAGING_EPSON_REMAP_GIT_BRANCH;
    process.env.STAGING_EPSON_REMAP_ENABLED = 'true';
  });
  afterAll(() => { process.env = originalEnv; });

  test('allows only the exact Epson remap request when all staging gates match', () => {
    const req = request();
    expect(isAllowedStagingEpsonRemap(req)).toBe(true);
    const res = response();
    const next = jest.fn();
    readOnlyGuard(req, res, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
  });

  test('allows the same exact route with Express baseUrl + path', () => {
    const req = request('POST', path, validBody, {
      baseUrl: '/api/admin',
      path: `/printer-devices/${STAGING_EPSON_REMAP_DEVICE_ID}/remap`
    });
    expect(isAllowedStagingEpsonRemap(req)).toBe(true);
  });

  test.each([
    ['different device', 'POST', '/api/admin/printer-devices/77554510-b102-40c7-957f-6f735eba0bdc/remap', validBody, {}],
    ['wrong method', 'PUT', path, validBody, {}],
    ['wrong suffix', 'POST', `${path}/extra`, validBody, {}],
    ['missing body', 'POST', path, null, {}],
    ['array body', 'POST', path, [validBody], {}],
    ['extra body field', 'POST', path, { ...validBody, isDefault: true }, {}],
    ['missing discovery ID', 'POST', path, { reason: validBody.reason }, {}],
    ['blank discovery ID', 'POST', path, { ...validBody, discoveryId: '  ' }, {}],
    ['short reason', 'POST', path, { ...validBody, reason: 'short' }, {}],
    ['oversized reason', 'POST', path, { ...validBody, reason: 'x'.repeat(501) }, {}],
    ['missing user', 'POST', path, validBody, { user: undefined }],
    ['unauthorized role', 'POST', path, validBody, { user: { id: 'x', role: 'USER' } }],
    ['missing user ID', 'POST', path, validBody, { user: { role: 'SUPERADMIN' } }]
  ])('blocks %s', (_label, method, url, body, overrides) => {
    const req = request(method, url, body, overrides);
    expect(isAllowedStagingEpsonRemap(req)).toBe(false);
    const res = response();
    const next = jest.fn();
    readOnlyGuard(req, res, next);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });

  test.each([
    ['production APP_ENV', 'APP_ENV', 'production'],
    ['Render disabled', 'RENDER', 'false'],
    ['wrong Render service ID', 'RENDER_SERVICE_ID', 'srv-production'],
    ['wrong Render service name', 'RENDER_SERVICE_NAME', 'printgo-backend-production'],
    ['wrong branch', 'RENDER_GIT_BRANCH', 'main'],
    ['missing feature flag', 'STAGING_EPSON_REMAP_ENABLED', undefined],
    ['false feature flag', 'STAGING_EPSON_REMAP_ENABLED', 'false']
  ])('fails closed for %s', (_label, key, value) => {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    expect(isAllowedStagingEpsonRemap(request())).toBe(false);
  });

  test('keeps global read-only behavior when the feature flag is off', () => {
    process.env.STAGING_EPSON_REMAP_ENABLED = 'false';
    const res = response();
    const next = jest.fn();
    readOnlyGuard(request(), res, next);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });

  test('does not alter non-read-only behavior', () => {
    process.env.ADMIN_READ_ONLY = 'false';
    const res = response();
    const next = jest.fn();
    readOnlyGuard(request(), res, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
  });
});
