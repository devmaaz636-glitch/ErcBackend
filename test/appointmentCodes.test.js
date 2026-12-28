const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const Redis = require('ioredis-mock');
const { createApp } = require('../src/app');

const ACCOUNTS = {
  one: { uid: 'ac-one', email: 'one@test.com', name: 'Code One', role: 'patient' },
  two: { uid: 'ac-two', email: 'two@test.com', name: 'Code Two', role: 'patient' },
};
let server;
const call = (token, path, method = 'GET', body) =>
  new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request(
      {
        host: '127.0.0.1', port: server.address().port, path, method,
        headers: { Authorization: `Bearer ${token}`, ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}) },
      },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(data || '{}') }));
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
const key = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

describe('appointment codes', () => {
  before(async () => {
    const app = createApp({
      redis: new Redis({ keyPrefix: 'codes:' }),
      mailer: { sendMail: async () => ({}) },
      users: { verifyIdToken: async (t) => { if (ACCOUNTS[t]) return { ...ACCOUNTS[t] }; throw new Error('x'); } },
      config: { trustProxy: 0, otpSecret: 'test-otp-secret-16+', reset: {} },
    });
    await app.locals.ready;
    server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
  });
  after(() => new Promise((r) => server.close(r)));

  it('gives every booking a different, random-looking code', async () => {
    const codes = [];
    for (const who of ['one', 'two']) {
      for (let i = 0; i < 12; i += 1) {
        const d = new Date();
        d.setDate(d.getDate() + 2 + i + (who === 'two' ? 0 : 0));
        if (d.getDay() === 0) d.setDate(d.getDate() + 1);
        const date = key(d);
        const slots = (await call(who, `/api/patient/availability?doctorId=dr-ahmed-khan&date=${date}`)).json.slots;
        const res = await call(who, '/api/patient/appointments', 'POST', {
          treatmentId: 'laser-hair-removal', doctorId: 'dr-ahmed-khan', date, time: slots[who === 'one' ? 0 : slots.length > 1 ? 1 : 0],
        });
        if (res.status === 201) codes.push(res.json.item.requestId);
      }
    }
    assert.ok(codes.length >= 12, `only ${codes.length} bookings made`);
    assert.equal(new Set(codes).size, codes.length);
    for (const code of codes) assert.match(code, /^APT-[2-9A-HJKMNP-Z]{6}$/);
  });
});
