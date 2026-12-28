const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const Redis = require('ioredis-mock');
const { createApp } = require('../src/app');

const ACCOUNTS = {
  doctor: { uid: 'bs-doctor', email: 'ercdoctor@gmail.com', role: 'doctor', doctorId: 'dr-ahmed-khan', branchId: 'br-dubai' },
  dubai: { uid: 'bs-dubai', email: 'd@test.com', role: 'clinic_manager', branchId: 'br-dubai' },
  riyadh: { uid: 'bs-riyadh', email: 'r@test.com', role: 'clinic_manager', branchId: 'br-riyadh' },
};
let server;

function call(token, path, method = 'GET', body) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request(
      {
        host: '127.0.0.1',
        port: server.address().port,
        path,
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        },
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(data || '{}') }));
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe('branch scoping of manager alerts', () => {
  let alertId;

  before(async () => {
    const app = createApp({
      redis: new Redis({ keyPrefix: 'branch-scope:' }),
      mailer: { sendMail: async () => ({}) },
      users: {
        verifyIdToken: async (token) => {
          if (ACCOUNTS[token]) return { ...ACCOUNTS[token] };
          throw new Error('bad token');
        },
      },
      config: { trustProxy: 0, otpSecret: 'test-otp-secret-16+', reset: {} },
    });
    await app.locals.ready;
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const day = new Date(Date.now() + 10 * 86400000).toISOString().slice(0, 10);
    const made = await call('doctor', '/api/doctor/schedule-requests', 'POST', {
      mode: 'leave',
      leaveFrom: day,
      leaveTo: day,
      reason: 'private reason',
    });
    assert.equal(made.status, 201);
    alertId = made.json.alert.id;
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  it('uses unguessable alert ids', () => {
    assert.match(alertId, /^malert-dsr-[0-9a-f-]{36}$/);
  });

  it("lets the branch's own manager open the alert", async () => {
    const res = await call('dubai', `/api/manager/alerts/${alertId}`);
    assert.equal(res.status, 200);
    assert.equal(res.json.item.id, alertId);
  });

  it("hides another branch's alert (read)", async () => {
    const res = await call('riyadh', `/api/manager/alerts/${alertId}`);
    assert.equal(res.status, 404);
    assert.equal(res.json.item, undefined);
  });

  it("refuses to change another branch's alert", async () => {
    const res = await call('riyadh', `/api/manager/alerts/${alertId}`, 'PATCH', { action: 'approve' });
    assert.equal(res.status, 404);
    const own = await call('dubai', `/api/manager/alerts/${alertId}`);
    assert.equal(own.json.item.actionNeeded, true);
  });

  it("does not list another branch's alerts", async () => {
    const res = await call('riyadh', '/api/manager/alerts');
    assert.equal(res.status, 200);
    assert.ok(!res.json.items.some((item) => item.id === alertId));
  });

  it('lets the right manager approve it', async () => {
    const res = await call('dubai', `/api/manager/alerts/${alertId}`, 'PATCH', { action: 'approve' });
    assert.equal(res.status, 200);
    assert.equal(res.json.item.resolvedAction, 'approve');
  });
});
