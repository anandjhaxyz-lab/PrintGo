const { readOnlyGuard } = require('../src/middlewares/readOnlyGuard');

describe('late cash-return attestation read-only protection', () => {
  const previous = process.env.ADMIN_READ_ONLY;
  afterAll(() => {
    if (previous === undefined) delete process.env.ADMIN_READ_ONLY;
    else process.env.ADMIN_READ_ONLY = previous;
  });

  test('does not add an exception to the global admin read-only guard', () => {
    process.env.ADMIN_READ_ONLY = 'true';
    const req = {
      method: 'POST',
      baseUrl: '/api/admin',
      path: '/jobs/e55f09cc/late-cash-return-attestation',
      originalUrl: '/api/admin/jobs/e55f09cc/late-cash-return-attestation',
      user: { id: 'superadmin-1', role: 'SUPERADMIN' },
      body: {
        confirmationShortId: 'e55f09cc',
        reason: 'Historical cash return reviewed by operator.'
      }
    };
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(body) { this.body = body; return this; }
    };
    const next = jest.fn();

    readOnlyGuard(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(403);
    expect(res.body.error).toMatch(/Read-Only Monitoring Mode/);
  });
});
