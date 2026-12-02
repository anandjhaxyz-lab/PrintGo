describe('Legacy kiosk session creation fails closed without an active printer', () => {
  let prisma;
  let controller;
  let jwt;
  let originalJwtSecret;

  beforeEach(() => {
    originalJwtSecret = process.env.JWT_SECRET;
    process.env.JWT_SECRET = 'test_session_jwt_secret_2026';
    jest.resetModules();
    prisma = {
      machine: {
        findUnique: jest.fn(),
        findFirst: jest.fn()
      },
      session: {
        create: jest.fn()
      }
    };
    jwt = {
      sign: jest.fn(() => 'test-session-token'),
      verify: jest.fn()
    };
    jest.doMock('../src/utils/prisma', () => prisma);
    jest.doMock('../src/modules/auth/auth.service', () => ({}));
    jest.doMock('jsonwebtoken', () => jwt);
    jest.doMock('../src/services/pricing.service', () => ({
      getPricingProfile: jest.fn(),
      serializePublicPricingProfile: jest.fn()
    }));
    jest.doMock('../src/config/cashfree.config', () => ({
      resolveCashfreeEnv: jest.fn(() => ({ env: 'sandbox', error: null }))
    }));
    controller = require('../src/modules/auth/auth.controller');
  });

  afterEach(() => {
    if (originalJwtSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = originalJwtSecret;
    jest.resetModules();
  });

  const makeContext = (body = {}) => {
    const req = { body };
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn()
    };
    const next = jest.fn();
    return { req, res, next };
  };

  test('does not persist a session with a null Machine when no ACTIVE fallback exists', async () => {
    prisma.machine.findFirst.mockResolvedValue(null);
    const ctx = makeContext();

    await controller.createSession(ctx.req, ctx.res, ctx.next);

    expect(ctx.next).toHaveBeenCalledTimes(1);
    expect(ctx.next.mock.calls[0][0]).toMatchObject({ statusCode: 503 });
    expect(prisma.session.create).not.toHaveBeenCalled();
    expect(jwt.sign).not.toHaveBeenCalled();
  });

  test('rejects an explicitly selected INACTIVE Machine', async () => {
    prisma.machine.findUnique.mockResolvedValue({
      id: 'machine-inactive',
      machineKey: 'test-key',
      status: 'INACTIVE'
    });
    const ctx = makeContext({ machineId: 'machine-inactive' });

    await controller.createSession(ctx.req, ctx.res, ctx.next);

    expect(ctx.next).toHaveBeenCalledTimes(1);
    expect(ctx.next.mock.calls[0][0]).toMatchObject({ statusCode: 403 });
    expect(prisma.session.create).not.toHaveBeenCalled();
    expect(jwt.sign).not.toHaveBeenCalled();
  });

  test('creates a machine-owned session only for an ACTIVE Machine', async () => {
    prisma.machine.findUnique.mockResolvedValue({
      id: 'machine-active',
      machineKey: 'test-key',
      status: 'ACTIVE'
    });
    prisma.session.create.mockImplementation(async ({ data }) => ({ ...data, id: 'session-1' }));
    const ctx = makeContext({ machineId: 'machine-active' });

    await controller.createSession(ctx.req, ctx.res, ctx.next);

    expect(ctx.next).not.toHaveBeenCalled();
    expect(prisma.session.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        machineId: 'machine-active',
        status: 'WAITING_FOR_MOBILE'
      })
    });
    expect(jwt.sign).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: expect.any(String),
        machineId: 'machine-active',
        type: 'session'
      }),
      expect.any(String),
      { expiresIn: '1h' }
    );
    expect(ctx.res.status).toHaveBeenCalledWith(200);
    expect(ctx.res.json).toHaveBeenCalledWith(expect.objectContaining({
      success: true,
      sessionToken: 'test-session-token'
    }));
  });
});
