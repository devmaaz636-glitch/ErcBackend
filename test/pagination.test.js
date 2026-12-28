const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const Redis = require('ioredis-mock');
const { createApp } = require('../src/app');

let server;
const call = (path) =>
  new Promise((resolve, reject) => {
    http
      .get(
        { host: '127.0.0.1', port: server.address().port, path, headers: { Authorization: 'Bearer m' } },
        (res) => {
          let data = '';
          res.on('data', (c) => (data += c));
          res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(data || '{}') }));
        }
      )
      .on('error', reject);
  });

describe('optional pagination', () => {
  before(async () => {
    const app = createApp({
      redis: new Redis({ keyPrefix: 'paging:' }),
      mailer: { sendMail: async () => ({}) },
      users: {
        verifyIdToken: async () => ({ uid: 'pg-m', email: 'm@test.com', role: 'clinic_manager', branchId: 'br-dubai' }),
      },
      config: { trustProxy: 0, otpSecret: 'test-otp-secret-16+', reset: {} },
    });
    await app.locals.ready;
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  });
  after(() => new Promise((resolve) => server.close(resolve)));

  it('returns everything when no limit is given (unchanged behaviour)', async () => {
    const all = await call('/api/manager/treatments');
    assert.equal(all.status, 200);
    assert.ok(all.json.items.length >= 3);
    assert.equal('nextCursor' in all.json, false);
  });

  it('pages through the list without gaps or repeats', async () => {
    const all = (await call('/api/manager/treatments')).json.items.map((i) => i.id);
    const seen = [];
    let cursor = '';
    for (let i = 0; i < 100; i += 1) {
      const page = await call(`/api/manager/treatments?limit=2${cursor ? `&cursor=${cursor}` : ''}`);
      assert.equal(page.status, 200);
      assert.ok(page.json.items.length <= 2);
      assert.equal(page.json.total, all.length);
      seen.push(...page.json.items.map((x) => x.id));
      if (!page.json.nextCursor) break;
      cursor = page.json.nextCursor;
    }
    assert.deepEqual(seen, all);
  });

  it('rejects bad limit or cursor', async () => {
    for (const q of ['limit=0', 'limit=500', 'limit=abc', 'limit=2&cursor=!!', 'limit=2&cursor=LTE']) {
      const r = await call(`/api/manager/treatments?${q}`);
      assert.equal(r.status, 400, q);
      assert.equal(r.json.error, 'INVALID_PAGE', q);
    }
  });
});
