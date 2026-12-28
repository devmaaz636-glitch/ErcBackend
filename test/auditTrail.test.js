const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const Redis = require('ioredis-mock');
const { createApp } = require('../src/app');

const ACCOUNTS = {
  boss: { uid: 'at-boss', email: 'boss@test.com', role: 'super_admin' },
  doctor: { uid: 'at-doctor', email: 'ercdoctor@gmail.com', role: 'doctor', doctorId: 'dr-ahmed-khan', branchId: 'br-dubai' },
  manager: { uid: 'at-manager', email: 'm@test.com', role: 'clinic_manager', branchId: 'br-dubai' },
};
let server;
const call = (token, path) =>
  fetch(`http://127.0.0.1:${server.address().port}${path}`, { headers: { Authorization: `Bearer ${token}` } }).then(async (r) => ({
    status: r.status,
    json: await r.json(),
  }));
const settle = () => new Promise((r) => setTimeout(r, 30));

describe('audit trail', () => {
  before(async () => {
    const app = createApp({
      redis: new Redis({ keyPrefix: 'audit-trail:' }),
      mailer: { sendMail: async () => ({}) },
      users: {
        verifyIdToken: async (token) => ({ ...ACCOUNTS[token] }),
        listStaff: async () => [],
      },
      config: { trustProxy: 0, otpSecret: 'test-otp-secret-16+', reset: {} },
    });
    await app.locals.ready;
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  });
  after(() => new Promise((resolve) => server.close(resolve)));

  it('records staff sign-in once, and who listed patients', async () => {
    await call('doctor', '/api/me');
    await call('doctor', '/api/me');
    await call('doctor', '/api/doctor/patients');
    await call('manager', '/api/manager/patients');
    await settle();
    const log = (await call('boss', '/api/platform/audit?limit=50')).json.items;
    assert.equal(log.filter((e) => e.action === 'signin' && e.actorUid === 'at-doctor').length, 1);
    assert.ok(log.some((e) => e.action === 'doctor.list-patients' && e.actorUid === 'at-doctor'));
    assert.ok(log.some((e) => e.action === 'manager.list-patients' && e.branchId === 'br-dubai'));
  });

  it('keeps the log closed to everyone but a super admin', async () => {
    assert.equal((await call('doctor', '/api/platform/audit')).status, 403);
    assert.equal((await call('manager', '/api/platform/audit')).status, 403);
  });
});
