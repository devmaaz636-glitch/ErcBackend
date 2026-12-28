const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const Redis = require('ioredis-mock');
const { createApp } = require('../src/app');

const ACCOUNTS = {
  unverified: { uid: 'ev-1', email: 'u@test.com', name: 'Una', role: 'patient', emailVerified: false },
  verified: { uid: 'ev-2', email: 'v@test.com', name: 'Vera', role: 'patient', emailVerified: true },
};
let server;
const sent = [];

function book(token, body) {
  return fetch(`http://127.0.0.1:${server.address().port}/api/patient/appointments`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, json: await r.json() }));
}

function workday(min) {
  const d = new Date();
  d.setDate(d.getDate() + min);
  if (d.getDay() === 0) d.setDate(d.getDate() + 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

describe('booking needs a confirmed email', () => {
  before(async () => {
    const app = createApp({
      redis: new Redis({ keyPrefix: 'email-verified:' }),
      mailer: { sendMail: async (mail) => sent.push(mail) },
      users: {
        verifyIdToken: async (token) => ({ ...ACCOUNTS[token] }),
        emailVerificationLink: async () => 'https://example.test/verify',
      },
      config: { trustProxy: 0, otpSecret: 'test-otp-secret-16+', reset: {} },
    });
    await app.locals.ready;
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  });
  after(() => new Promise((resolve) => server.close(resolve)));

  const slot = (day) => ({ treatmentId: 'laser-hair-removal', doctorId: 'dr-ahmed-khan', date: workday(day), time: '09:00 AM' });

  it('refuses an unconfirmed address and sends a new link', async () => {
    const res = await book('unverified', slot(5));
    assert.equal(res.status, 403);
    assert.equal(res.json.error, 'EMAIL_NOT_VERIFIED');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, 'u@test.com');
    assert.match(sent[0].text, /https:\/\/example\.test\/verify/);
  });

  it('lets a confirmed address book', async () => {
    const res = await book('verified', slot(6));
    assert.equal(res.status, 201);
  });
});
