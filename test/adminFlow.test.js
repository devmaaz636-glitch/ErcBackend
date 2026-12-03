const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const Redis = require('ioredis-mock');
const { createApp } = require('../src/app');

const ACCOUNTS = {
  admin: { uid: 'a-admin', email: 'admin@test.com', role: 'admin' },
  patient: { uid: 'a-patient', email: 'ap@test.com', name: 'Admin Flow Patient', role: 'patient' },
  manager: { uid: 'a-manager', email: 'am@test.com', role: 'clinic_manager', branchId: 'br-dubai' },
};

const staff = new Map([
  ['a-manager', { uid: 'a-manager', name: 'Dubai Manager', email: 'am@test.com', branchId: 'br-dubai', disabled: false }],
]);
const mails = [];
const users = {
  verifyIdToken: async (token) => {
    if (!ACCOUNTS[token]) throw new Error('bad token');
    return { ...ACCOUNTS[token] };
  },
  listStaff: async () => [...staff.values()].map((m) => ({ ...m })),
  createManager: async ({ email, name, branchId }) => {
    if ([...staff.values()].some((m) => m.email === email)) {
      throw Object.assign(new Error('An account with this email already exists.'), { code: 'EMAIL_EXISTS' });
    }
    const created = { uid: `m-${staff.size}`, name, email, branchId, disabled: false };
    staff.set(created.uid, created);
    return { ...created };
  },
  setManagerBranch: async (uid, branchId) => Object.assign(staff.get(uid), { branchId }),
  setDisabled: async (uid, disabled) => Object.assign(staff.get(uid), { disabled }),
  passwordSetupLink: async (email) => `https://example.test/setup?for=${email}`,
};

const redis = new Redis({ keyPrefix: 'admin-flow:' });
let server;

async function start() {
  const app = createApp({
    redis,
    mailer: { sendMail: async (mail) => mails.push(mail) },
    users,
    config: { trustProxy: 0, otpSecret: 'test-otp-secret-16+', reset: {} },
  });
  await app.locals.ready;
  const next = http.createServer(app);
  await new Promise((resolve) => next.listen(0, '127.0.0.1', resolve));
  return next;
}

async function call(token, path, method = 'GET', body) {
  const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, json: await res.json() };
}
const admin = (path, method, body) => call('admin', path, method, body);
const catalog = async (branchId) => (await call('patient', `/api/patient/catalog?branchId=${branchId}`)).json;

function workday(min) {
  const date = new Date();
  date.setDate(date.getDate() + min);
  if (date.getDay() === 0) date.setDate(date.getDate() + 1);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

describe('head-office admin flow', () => {
  let booking;

  before(async () => {
    server = await start();
  });
  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await redis.quit();
  });

  it('is closed to every other role', async () => {
    for (const token of ['patient', 'manager']) {
      assert.equal((await call(token, '/api/admin/dashboard')).status, 403);
      assert.equal((await call(token, '/api/admin/managers', 'POST', {})).status, 403);
    }
  });

  it('starts with no invented numbers and sees real bookings', async () => {
    const empty = (await admin('/api/admin/dashboard')).json;
    assert.deepEqual(empty.stats, { yesterday: 0, lastMonth: 0, today: 0, pending: 0, upcoming: 0, month: 0, completed: 0, canceled: 0 });
    assert.equal(empty.leaderboard.length, 10);

    const created = await call('patient', '/api/patient/appointments', 'POST', {
      treatmentId: 'laser-hair-removal', doctorId: 'dr-ahmed-khan', date: workday(4), time: '09:00 AM',
    });
    booking = created.json.item;
    const list = (await admin('/api/admin/appointments')).json.items;
    assert.equal(list.length, 1);
    assert.equal(list[0].patientName, 'Admin Flow Patient');
    // operations only: no contact or medical data
    for (const key of ['patientUid', 'phone', 'email', 'allergies', 'medications', 'notes', 'document']) {
      assert.ok(!(key in list[0]), key);
    }
    assert.equal((await admin('/api/admin/appointments?region=KSA')).json.items.length, 0);
    const uae = (await admin('/api/admin/dashboard?region=UAE')).json;
    assert.equal(uae.stats.pending, 1);
    assert.ok(uae.leaderboard.every((b) => b.region === 'UAE'));
  });

  it('adds a branch patients can see, and protects one with open bookings', async () => {
    const created = await admin('/api/admin/branches', 'POST', {
      name: 'ERC Jeddah', city: 'Jeddah', region: 'KSA', address: 'Corniche Road',
    });
    assert.equal(created.status, 201);
    assert.ok((await catalog('')).clinics.some((c) => c.name === 'ERC Jeddah'));
    assert.equal((await admin('/api/admin/branches', 'POST', { name: 'ERC Jeddah', city: 'J', region: 'KSA', address: 'x' })).status, 400);

    const blocked = await admin('/api/admin/branches/br-dubai', 'PATCH', { status: 'inactive' });
    assert.equal(blocked.status, 400);
    assert.equal(blocked.json.error, 'BRANCH_HAS_APPOINTMENTS');

    assert.equal((await admin(`/api/admin/branches/${created.json.item.id}`, 'PATCH', { status: 'inactive' })).status, 200);
    assert.ok(!(await catalog('')).clinics.some((c) => c.name === 'ERC Jeddah'));
  });

  it('invites managers by email and never strands a branch with open bookings', async () => {
    const last = await admin('/api/admin/managers/a-manager', 'PATCH', { disabled: true });
    assert.equal(last.json.error, 'LAST_MANAGER');

    const created = await admin('/api/admin/managers', 'POST', { name: 'Second', email: 'second@test.com', branchId: 'br-dubai' });
    assert.equal(created.status, 201);
    assert.equal(created.json.emailed, true);
    assert.ok(mails.some((m) => m.to === 'second@test.com' && m.text.includes('example.test/setup')));
    assert.ok(!JSON.stringify(created.json).includes('example.test/setup'));
    assert.equal((await admin('/api/admin/managers', 'POST', { name: 'Again', email: 'second@test.com', branchId: 'br-dubai' })).status, 400);

    assert.equal((await admin('/api/admin/managers/a-manager', 'PATCH', { disabled: true })).status, 200);
    assert.equal(staff.get('a-manager').disabled, true);
  });

  it('edits the base catalog without changing existing bookings, and sets quotas', async () => {
    const edited = await admin('/api/admin/treatments/laser-hair-removal', 'PATCH', { price: 700 });
    assert.equal(edited.status, 200);
    assert.equal((await catalog('br-dubai')).treatments.find((t) => t.id === 'laser-hair-removal').price, 700);
    const mine = (await call('patient', '/api/patient/appointments')).json.items;
    assert.equal(mine.find((a) => a.id === booking.id).basePrice, 600);

    const added = await admin('/api/admin/treatments', 'POST', {
      name: 'Head Office Facial', department: 'Skincare', durationMin: 45, sessions: 2, price: 350,
    });
    assert.equal(added.status, 201);
    assert.ok((await catalog('br-riyadh')).treatments.some((t) => t.id === added.json.item.id));
    await admin(`/api/admin/treatments/${added.json.item.id}`, 'DELETE');
    assert.ok(!(await catalog('br-riyadh')).treatments.some((t) => t.id === added.json.item.id));

    const quota = await admin('/api/admin/branches/br-dubai/quotas/laser-hair-removal', 'PUT', { target: 20 });
    assert.equal(quota.json.item.quotas[0].target, 20);
    const card = (await call('manager', '/api/manager/dashboard')).json.treatments.find((t) => t.name === 'Laser Hair Removal');
    assert.equal(card.quota, 20);
    assert.equal(card.quotaConfigured, true);
  });

  it('keeps admin changes after a restart', async () => {
    await new Promise((resolve) => server.close(resolve));
    server = await start();
    const branches = (await admin('/api/admin/branches')).json.items;
    assert.ok(branches.some((b) => b.name === 'ERC Jeddah' && b.status === 'inactive'));
    assert.equal((await admin('/api/admin/treatments')).json.items.find((t) => t.id === 'laser-hair-removal').price, 700);
    assert.equal((await admin('/api/admin/branches/br-dubai')).json.item.quotas[0].target, 20);
  });
});
