const {
  readOnlyGuard,
  isAllowedStagingAmbiguityResolution
} = require('../src/middlewares/readOnlyGuard');

describe('Staging one-job ambiguity resolution exemption', () => {
  const originalEnv = { ...process.env };

  const validPath = '/api/jobs/4db78f8d/resolve-ambiguity';
  const validReason = 'Verified no physical page was printed';

  const makeReq = (overrides = {}) => {
    const path = overrides.path || validPath;

    return {
      method: overrides.method || 'POST',
      originalUrl: path,
      path,
      baseUrl: '',
      params: overrides.params || { id: '4db78f8d' },
      user: Object.prototype.hasOwnProperty.call(overrides, 'user')
        ? overrides.user
        : { id: 'admin-1', role: 'SUPERADMIN' },
      body: Object.prototype.hasOwnProperty.call(overrides, 'body')
        ? overrides.body
        : {
            outcome: 'FAILED',
            reason: validReason
          }
    };
  };

  const makeRes = () => ({
    status: jest.fn(function (code) {
      this.code = code;
      return this;
    }),
    json: jest.fn(function (payload) {
      this.payload = payload;
      return this;
    })
  });

  const setValidEnvironment = () => {
    process.env.ADMIN_READ_ONLY = 'true';
    process.env.APP_ENV = 'staging';
    process.env.RENDER = 'true';
    process.env.RENDER_SERVICE_ID = 'srv-dbqpapon74is73csbc80';
    process.env.RENDER_SERVICE_NAME = 'printgo-backend-staging';
    process.env.RENDER_GIT_BRANCH = 'fix/staging-legacy-qr-revoke-guard';
    process.env.STAGING_AMBIGUITY_RESOLUTION_ENABLED = 'true';
  };

  beforeEach(() => {
    process.env = { ...originalEnv };
    setValidEnvironment();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  test('allows only the approved job FAILED request', () => {
    const req = makeReq();

    expect(isAllowedStagingAmbiguityResolution(req)).toBe(true);

    const res = makeRes();
    const next = jest.fn();

    readOnlyGuard(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
  });

  test('allows evidence as the audit reason fallback', () => {
    const req = makeReq({
      body: {
        outcome: 'FAILED',
        evidence: validReason
      }
    });

    expect(isAllowedStagingAmbiguityResolution(req)).toBe(true);
  });

  test.each([
    ['wrong environment', 'APP_ENV', 'production'],
    ['missing Render flag', 'RENDER', undefined],
    ['wrong service ID', 'RENDER_SERVICE_ID', 'production-service'],
    ['wrong service name', 'RENDER_SERVICE_NAME', 'printgo-backend'],
    ['wrong branch', 'RENDER_GIT_BRANCH', 'feature/other-branch'],
    ['missing exemption flag', 'STAGING_AMBIGUITY_RESOLUTION_ENABLED', undefined]
  ])('fails closed for %s', (_label, key, value) => {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }

    expect(isAllowedStagingAmbiguityResolution(makeReq())).toBe(false);
  });

  test.each([
    ['different job path', '/api/jobs/11111111/resolve-ambiguity'],
    ['extra path segment', `${validPath}/extra`],
    ['different endpoint', '/api/jobs/4db78f8d/status']
  ])('rejects %s', (_label, path) => {
    expect(isAllowedStagingAmbiguityResolution(makeReq({ path }))).toBe(false);
  });

  test('rejects mismatched route parameter', () => {
    const req = makeReq({ params: { id: '11111111' } });

    expect(isAllowedStagingAmbiguityResolution(req)).toBe(false);
  });

  test('rejects non-POST methods', () => {
    for (const method of ['GET', 'PUT', 'PATCH', 'DELETE']) {
      expect(
        isAllowedStagingAmbiguityResolution(makeReq({ method }))
      ).toBe(false);
    }
  });

  test('rejects COMPLETED outcome', () => {
    const req = makeReq({
      body: { outcome: 'COMPLETED', reason: validReason }
    });

    expect(isAllowedStagingAmbiguityResolution(req)).toBe(false);
  });

  test.each([
    ['STAFF', { id: 'staff-1', role: 'STAFF' }],
    ['OPERATOR', { id: 'operator-1', role: 'OPERATOR' }],
    ['CUSTOMER', { id: 'customer-1', role: 'CUSTOMER' }],
    ['missing user', undefined]
  ])('rejects unauthorized role: %s', (_label, user) => {
    expect(isAllowedStagingAmbiguityResolution(makeReq({ user }))).toBe(false);
  });

  test.each([
    ['missing body', undefined],
    ['array body', []],
    ['missing reason', { outcome: 'FAILED' }],
    ['short reason', { outcome: 'FAILED', reason: 'too short' }],
    ['oversized reason', { outcome: 'FAILED', reason: 'x'.repeat(501) }],
    ['extra field', { outcome: 'FAILED', reason: validReason, physicalConfirmation: true }],
    ['invalid outcome', { outcome: 'CANCELLED', reason: validReason }]
  ])('rejects invalid body: %s', (_label, body) => {
    expect(
      isAllowedStagingAmbiguityResolution(makeReq({ body }))
    ).toBe(false);
  });

  test('keeps PUT status mutation blocked by ADMIN_READ_ONLY', () => {
    const req = makeReq({
      method: 'PUT',
      path: '/api/jobs/4db78f8d/status',
      body: { status: 'FAILED' }
    });

    const res = makeRes();
    const next = jest.fn();

    readOnlyGuard(req, res, next);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });

  test('rejects malformed request objects', () => {
    expect(isAllowedStagingAmbiguityResolution(null)).toBe(false);
    expect(isAllowedStagingAmbiguityResolution(undefined)).toBe(false);
    expect(isAllowedStagingAmbiguityResolution('invalid')).toBe(false);
  });
});