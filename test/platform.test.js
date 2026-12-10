const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const Redis = require('ioredis-mock');
const { createApp } = require('../src/app');

const ACCOUNTS = {
  boss: { uid: 's1', email: 'boss@test.com', role: 'super_admin' },
  admin: { uid: 'a1', email: 'admin@test.com', role: 'admin' },
  patient: { uid: 'p1', email: 'p@test.com', name: 'P', role: 'patient' },
};
const admins = new Map();
const mails = [];
const users = {
  verifyIdToken: async (t) => {
    if (!ACCOUNTS[t]) throw new Error('bad');
    return { ...ACCOUNTS[t] };
  },
  listStaff: async (role) => (role === 'admin' ? [...admins.values()] : role === 'super_admin' ? [{ uid: 's1' }] : []),
  createAdmin: async ({ email, name }) => {
    if ([...admins.values()].some((a) => a.email === email)) {
      throw Object.assign(new Error('An account with this email already exists.'), { code: 'EMAIL_EXISTS' });
    }
    const a = { uid: `ad-${admins.size}`, email, name, disabled: false };
    admins.set(a.uid, a);
    return a;
  },
  setDisabled: async (uid, disabled) => Object.assign(admins.get(uid), { disabled }),
  passwordSetupLink: async (email) => `https://example.test/?for=${email}`,
};
let server;
const call = async (token, path, method = 'GET', body) => {
  const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, json: await res.json() };
};

describe('platform (super admin)', () => {
  before(async () => {
    const app = createApp({
      redis: new Redis({ keyPrefix: 'platform:' }),
      mailer: { sendMail: async (m) => mails.push(m) },
      users,
      config: { trustProxy: 0, otpSecret: 'test-otp-secret-16+', reset: {} },
    });
    await app.locals.ready;
    server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
  });
  after(() => server.close());

  it('keeps the platform area to super admins', async () => {
    assert.equal((await call('admin', '/api/platform/admins')).status, 403);
    assert.equal((await call('patient', '/api/platform/status')).status, 403);
    assert.equal((await call('boss', '/api/platform/admins')).status, 200);
  });

  it('invites, disables and re-enables an admin, and mails a setup link', async () => {
    const made = await call('boss', '/api/platform/admins', 'POST', { email: 'New@Test.com', name: 'New Admin' });
    assert.equal(made.status, 201);
    assert.equal(made.json.emailed, true);
    assert.equal(mails.at(-1).to, 'new@test.com');
    const dup = await call('boss', '/api/platform/admins', 'POST', { email: 'new@test.com', name: 'Again' });
    assert.equal(dup.status, 400);
    const uid = made.json.item.uid;
    assert.equal((await call('boss', `/api/platform/admins/${uid}`, 'PATCH', { disabled: true })).json.item.disabled, true);
    assert.equal((await call('boss', `/api/platform/admins/${uid}`, 'PATCH', { disabled: false })).json.item.disabled, false);
    assert.equal((await call('boss', `/api/platform/admins/${uid}/password-link`, 'POST')).json.emailed, true);
    assert.equal((await call('boss', '/api/platform/admins/nope', 'PATCH', { disabled: true })).status, 404);
  });

  it('records those actions in the audit log', async () => {
    const log = (await call('boss', '/api/platform/audit')).json.items;
    const actions = log.map((e) => e.action);
    assert.ok(actions.includes('admin.create') && actions.includes('admin.disable') && actions.includes('admin.enable'));
    assert.equal(log[0].actorEmail, 'boss@test.com');
  });

  it('lets a super admin use head-office routes, and audits their changes', async () => {
    assert.equal((await call('boss', '/api/admin/dashboard')).status, 200);
    const a = await call('boss', '/api/admin/analytics');
    assert.equal(a.status, 200);
    assert.equal(a.json.series.daily.length, 7);
    assert.equal(a.json.series.weekly.length, 8);
    assert.equal(a.json.series.monthly.length, 6);
    assert.equal((await call('patient', '/api/admin/analytics')).status, 403);
  });

  it('reports system status', async () => {
    const s = (await call('boss', '/api/platform/status')).json;
    assert.equal(s.services.redis, true);
    assert.equal(s.accounts.superAdmins, 1);
  });
});
