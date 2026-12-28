const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const Redis = require('ioredis-mock');
const { createApp } = require('../src/app');

const ACCOUNTS = {
  patient: { uid: 'h-patient', email: 'hp@test.com', name: 'Hardening Patient', role: 'patient' },
};
const signups = [];
const mails = [];
const users = {
  verifyIdToken: async (token) => {
    if (!ACCOUNTS[token]) throw new Error('bad token');
    return { ...ACCOUNTS[token] };
  },
  emailVerificationLink: async (email) => `https://example.test/verify?for=${email}`,
  createPatientAccount: async (input) => {
    signups.push(input);
    return { uid: `new-${signups.length}`, email: input.email, name: input.fullName, role: 'patient', customToken: 't' };
  },
};

let server;
const redis = new Redis({ keyPrefix: 'hardening:' });

function call(method, path, { token, body, ip } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: server.address().port,
        path,
        method,
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(ip ? { 'X-Forwarded-For': ip } : {}),
        },
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, json: JSON.parse(data || '{}') }));
      }
    );
    req.on('error', reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
}

describe('authentication hardening', () => {
  before(async () => {
    const app = createApp({
      redis,
      mailer: { sendMail: async (m) => mails.push(m), sendResetCode: async () => ({}) },
      users,
      config: { trustProxy: 1, otpSecret: 'test-otp-secret-16+', reset: {} },
    });
    await app.locals.ready;
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    redis.disconnect();
  });

  const signup = (extra = {}, ip = '10.0.0.1') =>
    call('POST', '/api/auth/patient/signup', {
      ip,
      body: { fullName: 'New Person', email: 'new@test.com', password: 'abcdefg1', ...extra },
    });

  it('limits public signups per address, without blocking other addresses', async () => {
    for (let i = 0; i < 20; i += 1) assert.equal((await signup({}, '10.0.0.1')).status, 201);
    const blocked = await signup({}, '10.0.0.1');
    assert.equal(blocked.status, 429);
    assert.equal(blocked.json.error, 'RATE_LIMITED');
    assert.ok(Number(blocked.headers['retry-after']) > 0);
    assert.equal((await signup({}, '10.0.0.2')).status, 201);
  });

  it('emails a verification link after signup without blocking it', async () => {
    const res = await signup({ email: 'verify@test.com' }, '10.0.0.4');
    assert.equal(res.status, 201);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const mail = mails.find((m) => m.to === 'verify@test.com');
    assert.ok(mail && mail.text.includes('https://example.test/verify?for=verify@test.com'));
  });

  it('rejects oversized signup fields before reaching the account store', async () => {
    const before = signups.length;
    assert.equal((await signup({ password: `a1${'x'.repeat(200)}` }, '10.0.0.3')).status, 400);
    assert.equal((await signup({ fullName: 'N'.repeat(121) }, '10.0.0.3')).status, 400);
    assert.equal(signups.length, before);
  });

  it('accepts only known notification types of a sensible size', async () => {
    const send = (body) => call('POST', '/api/notifications/events', { token: 'patient', body });
    assert.equal((await send({ type: 'profileChanges', title: 'Profile updated', body: 'Done.' })).status, 200);
    assert.equal((await send({ type: 'not-a-real-type', title: 'x', body: 'y' })).status, 400);
    assert.equal((await send({ type: 'profileChanges', title: 'x'.repeat(121), body: 'y' })).status, 400);
    assert.equal((await send({ type: 'profileChanges', title: 'x', body: 'y'.repeat(501) })).status, 400);
  });

  it('limits how often one signed-in person can call a busy route', async () => {
    let blockedAt = 0;
    for (let i = 1; i <= 80 && !blockedAt; i += 1) {
      const res = await call('POST', '/api/notifications/events', {
        token: 'patient',
        body: { type: 'profileChanges', title: 'Hi', body: 'There' },
      });
      if (res.status === 429) {
        blockedAt = i;
        assert.equal(res.json.error, 'RATE_LIMITED');
      }
    }
    assert.ok(blockedAt > 0 && blockedAt <= 80, 'expected a 429 within 80 calls');
  });

  it('still requires a signed-in user for notification events', async () => {
    assert.equal((await call('POST', '/api/notifications/events', { body: { type: 'profileChanges', title: 'x', body: 'y' } })).status, 401);
  });
});

describe('security headers', () => {
  it('sends them on every answer, including errors', async () => {
    const app = createApp({
      redis: new Redis({ keyPrefix: 'headers:' }),
      mailer: { sendMail: async () => ({}) },
      users: { verifyIdToken: async () => { throw new Error('x'); } },
      config: { trustProxy: 0, otpSecret: 'test-otp-secret-16+', reset: {} },
    });
    await app.locals.ready;
    const local = http.createServer(app);
    await new Promise((resolve) => local.listen(0, '127.0.0.1', resolve));
    const res = await new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port: local.address().port, path: '/api/me' }, (r) => { r.resume(); r.on('end', () => resolve(r)); }).on('error', reject);
    });
    await new Promise((resolve) => local.close(resolve));
    assert.equal(res.statusCode, 401);
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
    assert.equal(res.headers['x-frame-options'], 'SAMEORIGIN');
    assert.ok(res.headers['strict-transport-security']);
    assert.equal(res.headers['x-powered-by'], undefined);
    assert.equal(res.headers['cross-origin-resource-policy'], 'cross-origin');
  });
});

describe('free-text limits', () => {
  it('refuses oversized text and notes', async () => {
    const app = createApp({
      redis: new Redis({ keyPrefix: 'limits:' }),
      mailer: { sendMail: async () => ({}) },
      users: { verifyIdToken: async () => ({ uid: 'lim', email: 'l@t.com', name: 'L', role: 'patient' }) },
      config: { trustProxy: 0, otpSecret: 'test-otp-secret-16+', reset: {} },
    });
    await app.locals.ready;
    const local = http.createServer(app);
    await new Promise((resolve) => local.listen(0, '127.0.0.1', resolve));
    const send = (body) =>
      new Promise((resolve, reject) => {
        const payload = JSON.stringify(body);
        const req = http.request(
          { host: '127.0.0.1', port: local.address().port, path: '/api/patient/appointments', method: 'POST',
            headers: { Authorization: 'Bearer x', 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } },
          (res) => { let d = ''; res.on('data', (c) => (d += c)); res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(d || '{}') })); }
        );
        req.on('error', reject);
        req.end(payload);
      });
    const huge = await send({ notes: 'x'.repeat(2001) });
    assert.equal(huge.status, 400);
    assert.equal(huge.json.error, 'FIELD_TOO_LONG');
    const d = new Date(Date.now() + 5 * 86400000);
    if (d.getDay() === 0) d.setDate(d.getDate() + 1);
    const date = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const base = { treatmentId: 'laser-hair-removal', doctorId: 'dr-ahmed-khan', date, time: '10:00 AM' };
    const long = await send({ ...base, notes: 'x'.repeat(501) });
    assert.equal(long.status, 400);
    assert.equal(long.json.error, 'INVALID_BOOKING');
    assert.match(long.json.message, /500 characters/);
    await new Promise((resolve) => local.close(resolve));
  });
});
