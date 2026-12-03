const {
  readOnlyGuard,
  isAllowedProductionManualCashReturn,
  PRODUCTION_MANUAL_CASH_RETURN_SERVICE_ID,
  PRODUCTION_MANUAL_CASH_RETURN_GIT_BRANCH
} = require('../src/middlewares/readOnlyGuard');

describe('readOnlyGuard — exact Production manual cash-return gate', () => {
  const KEYS = ['ADMIN_READ_ONLY','APP_ENV','RENDER','RENDER_SERVICE_ID','RENDER_SERVICE_NAME','RENDER_GIT_BRANCH','PRODUCTION_MANUAL_CASH_RETURN_ENABLED'];
  const saved = {};
  beforeAll(() => { for (const key of KEYS) saved[key] = process.env[key]; });
  beforeEach(() => {
    process.env.ADMIN_READ_ONLY = 'true';
    process.env.APP_ENV = 'production';
    process.env.RENDER = 'true';
    process.env.RENDER_SERVICE_ID = PRODUCTION_MANUAL_CASH_RETURN_SERVICE_ID;
    process.env.RENDER_SERVICE_NAME = 'printgo-backend-production';
    process.env.RENDER_GIT_BRANCH = PRODUCTION_MANUAL_CASH_RETURN_GIT_BRANCH;
    process.env.PRODUCTION_MANUAL_CASH_RETURN_ENABLED = 'true';
  });
  afterAll(() => { for (const key of KEYS) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; } });
  const request = (overrides = {}) => ({
    method: 'POST',
    originalUrl: '/api/admin/jobs/1070ddbb/confirm-cash-return',
    path: '/api/admin/jobs/1070ddbb/confirm-cash-return',
    user: { id: 'production-superadmin-1', role: 'SUPERADMIN' },
    body: { amount: 2, cashReturned: true, reason: 'Customer physically received ₹2 cash return at counter.' },
    ...overrides
  });
  const invoke = (req) => {
    const res = { statusCode: 200, status(code){this.statusCode=code;return this;}, json(){return this;} };
    const next = jest.fn();
    readOnlyGuard(req,res,next);
    return {res,next};
  };
  test('permits exact Production service and branch only with one-shot flag', () => {
    expect(isAllowedProductionManualCashReturn(request())).toBe(true);
    const {res,next}=invoke(request());
    expect(next).toHaveBeenCalledTimes(1);
    expect(res.statusCode).toBe(200);
  });
  test.each([
    ['staging app env',{APP_ENV:'staging'}],
    ['wrong service id',{RENDER_SERVICE_ID:'srv-dbqpapon74is73csbc80'}],
    ['wrong service name',{RENDER_SERVICE_NAME:'printgo-backend-staging'}],
    ['wrong branch',{RENDER_GIT_BRANCH:'fix/staging-legacy-qr-revoke-guard'}],
    ['flag off',{PRODUCTION_MANUAL_CASH_RETURN_ENABLED:'false'}],
    ['flag missing',{PRODUCTION_MANUAL_CASH_RETURN_ENABLED:undefined}],
    ['non-Render',{RENDER:'false'}]
  ])('fails closed for %s',(_label,env)=>{
    for(const [key,value] of Object.entries(env)){if(value===undefined)delete process.env[key];else process.env[key]=value;}
    const {res,next}=invoke(request());
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(403);
  });
  test.each([
    ['non-Superadmin',{user:{id:'staff-1',role:'STAFF'}}],
    ['wrong method',{method:'PUT'}],
    ['wrong path',{originalUrl:'/api/admin/jobs/1070ddbb/confirm-cash'}],
    ['different job',{originalUrl:'/api/admin/jobs/another-job/confirm-cash-return'}],
    ['cash not confirmed',{body:{amount:2,cashReturned:false,reason:'Customer did not confirm cash.'}}],
    ['wrong amount',{body:{amount:-2,cashReturned:true,reason:'Customer physically received cash.'}}],
    ['unexpected body key',{body:{amount:2,cashReturned:true,reason:'Customer physically received cash.',paymentStatus:'REFUNDED'}}]
  ])('blocks invalid request: %s',(_label,overrides)=>{
    const {res,next}=invoke(request(overrides));
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(403);
  });
});
