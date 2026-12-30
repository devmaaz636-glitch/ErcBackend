// A clinic manager must never see or change another branch's records.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const Redis = require('ioredis-mock');
const { createApp } = require('../src/app');

const ACCOUNTS = {
  patient: { uid: 'wb-patient', email: 'wbp@test.com', name: 'Secret Patient Name', role: 'patient' },
  dubai: { uid: 'wb-dubai', email: 'd@test.com', role: 'clinic_manager', branchId: 'br-dubai' },
  riyadh: { uid: 'wb-riyadh', email: 'r@test.com', role: 'clinic_manager', branchId: 'br-riyadh' },
};
let server;
async function call(token, path, method = 'GET', body) {
  const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const raw = await res.text();
  return { status: res.status, json: raw ? JSON.parse(raw) : {} };
}
const workday = (min) => {
  const d = new Date();
  d.setDate(d.getDate() + min);
  if (d.getDay() === 0) d.setDate(d.getDate() + 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

describe('wrong-branch access to every manager route', () => {
  let aptId;
  let doctorId;
  let treatmentId;

  before(async () => {
    const app = createApp({
      redis: new Redis({ keyPrefix: 'wrong-branch:' }),
      mailer: { sendMail: async () => ({}) },
      users: { verifyIdToken: async (token) => ({ ...ACCOUNTS[token] }), listStaff: async () => [] },
      config: { trustProxy: 0, otpSecret: 'test-otp-secret-16+', reset: {} },
    });
    await app.locals.ready;
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const made = await call('patient', '/api/patient/appointments', 'POST', {
      treatmentId: 'laser-hair-removal', doctorId: 'dr-ahmed-khan', date: workday(6), time: '09:00 AM',
    });
    assert.equal(made.status, 201, JSON.stringify(made.json));
    aptId = made.json.item.id;
    doctorId = 'dr-ahmed-khan';
    const t = await call('dubai', '/api/manager/treatments', 'POST', {
      name: 'Dubai Only Facial', department: 'Skincare', durationMin: 30, price: 300, sessions: 2,
    });
    assert.equal(t.status, 201, JSON.stringify(t.json));
    treatmentId = t.json.item.id;
  });
  after(() => new Promise((resolve) => server.close(resolve)));

  const notLeaked = (res) => {
    const body = JSON.stringify(res.json);
    assert.ok(!body.includes('Secret Patient Name'), 'patient name leaked');
    assert.ok(!body.includes('Dr. Ahmed') && !body.includes('Ahmed Khan'), 'doctor leaked');
    assert.ok(!body.includes('Dubai Only Facial'), 'treatment leaked');
  };

  it('Riyadh manager cannot read Dubai records by id', async () => {
    const routes = [
      `/api/manager/appointments/${aptId}`,
      `/api/manager/appointment-requests/${aptId}`,
      `/api/manager/treatments/${treatmentId}`,
      '/api/manager/patients/wb-patient',
      `/api/manager/doctors/${doctorId}`,
      `/api/manager/availability?doctorId=${doctorId}&date=${workday(6)}`,
    ];
    for (const path of routes) {
      const res = await call('riyadh', path);
      assert.ok([403, 404].includes(res.status), `${path} -> ${res.status}`);
      notLeaked(res);
    }
  });

  it('Riyadh manager cannot change Dubai records', async () => {
    const attempts = [
      ['PATCH', `/api/manager/appointment-requests/${aptId}`, { action: 'reject', reason: 'nope' }],
      ['PATCH', `/api/manager/treatments/${treatmentId}`, { name: 'Hacked', department: 'Skincare', durationMin: 30, price: 1, sessions: 1 }],
      ['DELETE', `/api/manager/treatments/${treatmentId}`],
      ['PATCH', `/api/manager/doctors/${doctorId}`, { name: 'Hacked', specialty: 'Laser Treatments' }],
      ['DELETE', `/api/manager/doctors/${doctorId}`],
    ];
    for (const [method, path, body] of attempts) {
      const res = await call('riyadh', path, method, body);
      assert.ok([403, 404].includes(res.status), `${method} ${path} -> ${res.status} ${JSON.stringify(res.json)}`);
    }
    // Dubai's data is exactly as it was.
    const apt = await call('dubai', `/api/manager/appointment-requests/${aptId}`);
    assert.equal(apt.status, 200);
    assert.equal(apt.json.item.status, 'pending');
    assert.equal((await call('dubai', `/api/manager/treatments/${treatmentId}`)).json.item.name, 'Dubai Only Facial');
    const doc = await call('dubai', `/api/manager/doctors/${doctorId}`);
    assert.equal(doc.status, 200);
    assert.notEqual(doc.json.item.name, 'Hacked');
  });

  it('Riyadh lists never contain Dubai items', async () => {
    for (const path of ['/api/manager/appointments', '/api/manager/appointment-requests', '/api/manager/patients', '/api/manager/doctors', '/api/manager/treatments', '/api/manager/dashboard', '/api/manager/alerts']) {
      const res = await call('riyadh', path);
      assert.equal(res.status, 200, path);
      notLeaked(res);
    }
  });
});

describe('control: the checks above can fail', () => {
  it('the Dubai manager does see Dubai records', async () => {
    const app = createApp({
      redis: new Redis({ keyPrefix: 'wrong-branch-control:' }),
      mailer: { sendMail: async () => ({}) },
      users: { verifyIdToken: async (token) => ({ ...ACCOUNTS[token] }), listStaff: async () => [] },
      config: { trustProxy: 0, otpSecret: 'test-otp-secret-16+', reset: {} },
    });
    await app.locals.ready;
    const local = http.createServer(app);
    await new Promise((resolve) => local.listen(0, '127.0.0.1', resolve));
    const previous = server;
    server = local;
    try {
      const made = await call('patient', '/api/patient/appointments', 'POST', {
        treatmentId: 'laser-hair-removal', doctorId: 'dr-ahmed-khan', date: workday(7), time: '09:00 AM',
      });
      assert.equal(made.status, 201);
      const dubai = await call('dubai', '/api/manager/appointments');
      assert.ok(JSON.stringify(dubai.json).includes('Secret Patient Name'));
      assert.ok(JSON.stringify((await call('dubai', '/api/manager/doctors')).json).includes('Ahmed'));
      const riyadh = await call('riyadh', '/api/manager/appointments');
      assert.ok(!JSON.stringify(riyadh.json).includes('Secret Patient Name'));
    } finally {
      server = previous;
      await new Promise((resolve) => local.close(resolve));
    }
  });
});
