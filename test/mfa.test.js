const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const Redis = require('ioredis-mock');
const { createApp } = require('../src/app');

const ACCOUNTS = {
  plainAdmin: { uid: 'mf-1', email: 'a@test.com', role: 'admin', mfa: false },
  mfaAdmin: { uid: 'mf-2', email: 'b@test.com', role: 'admin', mfa: true },
  plainBoss: { uid: 'mf-3', email: 'c@test.com', role: 'super_admin', mfa: false },
  manager: { uid: 'mf-4', email: 'd@test.com', role: 'clinic_manager', branchId: 'br-dubai', mfa: false },
};

async function start(requireMfa) {
  const app = createApp({
    redis: new Redis({ keyPrefix: `mfa-${requireMfa}:` }),
    mailer: { sendMail: async () => ({}) },
    users: { verifyIdToken: async (token) => ({ ...ACCOUNTS[token] }), listStaff: async () => [] },
    config: { trustProxy: 0, otpSecret: 'test-otp-secret-16+', reset: {}, requireMfa },
  });
  await app.locals.ready;
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  server.get = (token, path) =>
    fetch(`http://127.0.0.1:${server.address().port}${path}`, { headers: { Authorization: `Bearer ${token}` } }).then(async (r) => ({
      status: r.status, json: await r.json(),
    }));
  return server;
}

describe('MFA for head office', () => {
  let on;
  let off;
  before(async () => { on = await start(true); off = await start(false); });
  after(() => Promise.all([on, off].map((s) => new Promise((r) => s.close(r)))));

  it('refuses admin and super admin without a second factor when required', async () => {
    for (const who of ['plainAdmin', 'plainBoss']) {
      const res = await on.get(who, '/api/admin/dashboard');
      assert.equal(res.status, 403, who);
      assert.equal(res.json.error, 'MFA_REQUIRED', who);
    }
  });

  it('lets an admin with a second factor in, and does not touch other roles', async () => {
    assert.equal((await on.get('mfaAdmin', '/api/admin/dashboard')).status, 200);
    assert.equal((await on.get('manager', '/api/manager/dashboard')).status, 200);
  });

  it('changes nothing while the switch is off', async () => {
    assert.equal((await off.get('plainAdmin', '/api/admin/dashboard')).status, 200);
  });
});
