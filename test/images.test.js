const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const Redis = require('ioredis-mock');
const { createApp } = require('../src/app');

// 1x1 PNG
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

describe('doctor and treatment photo upload', () => {
  const redis = new Redis({ keyPrefix: 'images:' });
  let base;
  let server;

  before(async () => {
    const app = createApp({
      redis,
      mailer: { sendMail: async () => ({}) },
      users: {
        verifyIdToken: async (token) => ({
          uid: token,
          email: `${token}@test.com`,
          role: token === 'manager' ? 'clinic_manager' : 'patient',
          branchId: 'br-dubai',
        }),
      },
      config: { trustProxy: 0, otpSecret: 'test-otp-secret-16+', reset: {} },
    });
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await redis.quit();
  });

  const upload = (token, data) =>
    fetch(`${base}/api/images`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ data }),
    });

  it('lets a manager upload a picture that anyone can then load', async () => {
    const res = await upload('manager', PNG);
    assert.equal(res.status, 201);
    const { url } = await res.json();
    const picture = await fetch(`${base}${url}`);
    assert.equal(picture.status, 200);
    assert.equal(picture.headers.get('content-type'), 'image/png');
    assert.equal(Buffer.from(await picture.arrayBuffer()).toString('base64'), PNG);
  });

  it('rejects non-pictures, oversized files, patients and unknown ids', async () => {
    assert.equal((await upload('manager', Buffer.from('<svg onload=x>').toString('base64'))).status, 400);
    const big = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(3 * 1024 * 1024)]);
    assert.equal((await upload('manager', big.toString('base64'))).status, 400);
    assert.equal((await upload('patient', PNG)).status, 403);
    assert.equal((await fetch(`${base}/api/images/not-a-real-id`)).status, 404);
  });
});
