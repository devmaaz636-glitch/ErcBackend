const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const Redis = require('ioredis-mock');
const { createApp } = require('../src/app');

const ACCOUNTS = {
  manager: { uid: 'di-manager', email: 'm@test.com', role: 'clinic_manager', branchId: 'br-dubai' },
  admin: { uid: 'di-admin', email: 'a@test.com', role: 'admin' },
  riyadh: { uid: 'di-riyadh', email: 'r@test.com', role: 'clinic_manager', branchId: 'br-riyadh' },
};
const created = [];
const sent = [];
let server;

async function call(token, path, method = 'GET', body) {
  const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, json: await res.json() };
}

describe('adding a doctor and giving them a login', () => {
  before(async () => {
    const app = createApp({
      redis: new Redis({ keyPrefix: 'doctor-invite:' }),
      mailer: { sendMail: async (mail) => sent.push(mail) },
      users: {
        verifyIdToken: async (token) => ({ ...ACCOUNTS[token] }),
        listStaff: async (role) => (role === 'admin' ? [{ uid: 'di-admin', name: 'Head Office', email: 'a@test.com', disabled: false }] : created.filter((c) => c.role === role)),
        createDoctor: async ({ email, name, doctorId, branchId }) => {
          if (created.some((c) => c.email === email) || email === 'taken@test.com') {
            throw Object.assign(new Error('An account with this email already exists.'), { code: 'EMAIL_EXISTS' });
          }
          const account = { uid: `doc-${created.length}`, role: 'doctor', email, name, doctorId, branchId, disabled: false };
          created.push(account);
          return account;
        },
        passwordSetupLink: async (email) => `https://example.test/set-password?e=${encodeURIComponent(email)}`,
      },
      config: { trustProxy: 0, otpSecret: 'test-otp-secret-16+', reset: {} },
    });
    await app.locals.ready;
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  });
  after(() => new Promise((resolve) => server.close(resolve)));

  let doctorId;

  it('a manager adding a doctor sends no email to the doctor, but tells head office', async () => {
    const res = await call('manager', '/api/manager/doctors', 'POST', {
      name: 'Dr Newly Added', specialty: 'Laser Treatments', department: 'Laser Treatments', email: 'newdoc@test.com', phone: '123',
    });
    assert.equal(res.status, 201);
    assert.equal(res.json.needsLogin, true);
    doctorId = res.json.item.id;
    assert.equal(sent.length, 0, 'no email goes to the doctor yet');
    assert.equal(created.length, 0, 'no sign-in account yet');
    await new Promise((r) => setTimeout(r, 50));
    const feed = await call('admin', '/api/notifications/feed');
    assert.ok(feed.json.items.some((n) => /needs a login/i.test(n.title) && /Dr Newly Added/.test(n.body)));
  });

  it('head office creating the login emails the doctor a link to set a password', async () => {
    const res = await call('admin', `/api/admin/doctors/${doctorId}/login`, 'POST', { email: 'newdoc@test.com' });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    assert.equal(res.json.emailed, true);
    assert.equal(created.length, 1);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, 'newdoc@test.com');
    assert.match(sent[0].text + (sent[0].html || ''), /set-password/);
  });

  it('a manager cannot create the login themselves', async () => {
    const res = await call('manager', `/api/admin/doctors/${doctorId}/login`, 'POST', { email: 'x@test.com' });
    assert.equal(res.status, 403);
  });

  it('a manager can invite their own doctor in one step: login tied to the manager\'s branch, link emailed', async () => {
    const before = sent.length;
    const res = await call('manager', '/api/manager/doctors', 'POST', {
      name: 'Dr Invited', specialty: 'Laser Treatments', department: 'Laser Treatments',
      contact: { email: 'invited@test.com', phone: '1' }, invite: true, branchId: 'br-riyadh', role: 'admin',
    });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    assert.equal(res.json.needsLogin, false);
    assert.equal(res.json.emailed, true);
    const account = created.find((c) => c.email === 'invited@test.com');
    assert.ok(account);
    assert.equal(account.branchId, 'br-dubai', 'branch comes from the manager, not the request');
    assert.equal(account.role, 'doctor', 'role cannot be chosen by the request');
    assert.equal(sent.length, before + 1);
    assert.equal(sent[before].to, 'invited@test.com');
  });

  it('leaves no half-made doctor when the email already has an account', async () => {
    const list = async () => (await call('manager', '/api/manager/doctors')).json.items.map((d) => d.name);
    const before = await list();
    const res = await call('manager', '/api/manager/doctors', 'POST', {
      name: 'Dr Clash', specialty: 'Laser Treatments', department: 'Laser Treatments',
      contact: { email: 'taken@test.com', phone: '1' }, invite: true,
    });
    assert.equal(res.status, 400);
    assert.equal(res.json.error, 'EMAIL_EXISTS');
    assert.deepEqual(await list(), before);
  });

  it('invites later for an existing doctor, and resends the link', async () => {
    const made = await call('manager', '/api/manager/doctors', 'POST', {
      name: 'Dr Later', specialty: 'Laser Treatments', department: 'Laser Treatments', contact: { email: 'later@test.com', phone: '1' },
    });
    const id = made.json.item.id;
    const before = sent.length;
    const invite = await call('manager', `/api/manager/doctors/${id}/login`, 'POST', { email: 'later@test.com' });
    assert.equal(invite.status, 201, JSON.stringify(invite.json));
    assert.equal(sent.length, before + 1);
    const again = await call('manager', `/api/manager/doctors/${id}/login`, 'POST', { email: 'later@test.com' });
    assert.equal(again.status, 400);
    const resend = await call('manager', `/api/manager/doctors/${id}/login/password-link`, 'POST');
    assert.equal(resend.status, 200);
    assert.equal(sent.length, before + 2);
  });

  it('a manager from another branch cannot invite or resend for this branch\'s doctor', async () => {
    assert.equal((await call('riyadh', `/api/manager/doctors/${doctorId}/login`, 'POST', { email: 'spy@test.com' })).status, 404);
    assert.equal((await call('riyadh', `/api/manager/doctors/${doctorId}/login/password-link`, 'POST')).status, 404);
    assert.ok(!created.some((c) => c.email === 'spy@test.com'));
  });
});
