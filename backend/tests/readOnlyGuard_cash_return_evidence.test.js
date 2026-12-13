const { readOnlyGuard } = require('../src/middlewares/readOnlyGuard');

describe('historical cash-return evidence read-only protection', () => {
  const previous = process.env.ADMIN_READ_ONLY;
  afterAll(() => {
    if (previous === undefined) delete process.env.ADMIN_READ_ONLY;
    else process.env.ADMIN_READ_ONLY = previous;
  });

  test('blocks the new evidence endpoint while global admin read-only mode is enabled', () => {
    process.env.ADMIN_READ_ONLY = 'true';
    const req = {
      method: 'POST',
      baseUrl: '/api/admin',
      path: '/jobs/0be4d0bd/cash-return-evidence',
      originalUrl: '/api/admin/jobs/0be4d0bd/cash-return-evidence',
      user: { id: 'superadmin-1', role: 'SUPERADMIN' },
      body: {
        confirmationShortId: '0be4d0bd',
        cashReturned: true,
        returnedAt: '2026-12-12T10:00:00.000Z',
        operatorStatement: 'Operator confirms historical cash return.',
        customerAcknowledgement: 'PENDING'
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
