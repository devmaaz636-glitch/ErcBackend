const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const Redis = require('ioredis-mock');
const { createApp } = require('../src/app');
const { connectPostgres, createStorage } = require('../src/storage');
const { createRedisStorage } = require('../src/storage/redisStorage');
const { migrate } = require('../scripts/migrate-to-postgres');

const ACCOUNTS = {
  patient: { uid: 'pg-patient', email: 'pg@test.com', name: 'PG Patient', role: 'patient' },
  other: { uid: 'pg-other', email: 'pg2@test.com', name: 'Other', role: 'patient' },
  manager: { uid: 'pg-manager', email: 'm@test.com', role: 'clinic_manager', branchId: 'br-dubai' },
};
const config = { trustProxy: 0, otpSecret: 'test-otp-secret-16+', reset: {} };
const users = {
  verifyIdToken: async (token) => {
    if (!ACCOUNTS[token]) throw new Error('bad token');
    return { ...ACCOUNTS[token] };
  },
};

async function start(redis, storage) {
  const app = createApp({ redis, mailer: { sendMail: async () => ({}) }, users, config, storage });
  await app.locals.ready;
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  server.call = async (token, url, method = 'GET', body) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${url}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: await res.json() };
  };
  server.stop = () => new Promise((resolve) => server.close(resolve));
  return server;
}

function workday(min) {
  const date = new Date();
  date.setDate(date.getDate() + min);
  if (date.getDay() === 0) date.setDate(date.getDate() + 1);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

describe('PostgreSQL storage', () => {
  const redis = new Redis({ keyPrefix: 'pg-test:' });
  let database;
  let url;
  let storage;
  let server;

  before(async () => {
    const { default: EmbeddedPostgres } = await import('embedded-postgres');
    const port = 55000 + Math.floor(Math.random() * 900);
    database = new EmbeddedPostgres({
      databaseDir: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'erc-pg-')), 'data'),
      user: 'postgres',
      password: 'postgres',
      port,
      persistent: false,
      initdbFlags: ['--encoding=UTF8', '--locale=C'],
      onLog: () => {},
      onError: () => {},
    });
    await database.initialise();
    await database.start();
    await database.createDatabase('erc');
    url = `postgres://postgres:postgres@127.0.0.1:${port}/erc`;
  });

  after(async () => {
    await server?.stop();
    await storage?.close();
    await database?.stop();
    await redis.quit();
  });

  const book = (token, date, time, treatmentId = 'laser-hair-removal', doctorId = 'dr-ahmed-khan') =>
    server.call(token, '/api/patient/appointments', 'POST', { treatmentId, doctorId, date, time });

  it('migrates existing Redis records and leaves Redis untouched', async () => {
    // data created the old way
    server = await start(redis, createRedisStorage(redis));
    assert.equal((await book('patient', workday(5), '09:00 AM')).status, 201);
    await server.call('patient', '/api/patient/medical', 'PUT', { allergies: ['Latex'], medications: [] });
    await server.call('patient', '/api/patient/profile', 'PUT', {
      name: 'PG Patient', region: 'UAE', gender: 'Female', phone: '123',
    });
    await server.call('manager', '/api/manager/treatments', 'POST', {
      name: 'Peel', department: 'Skincare', durationMin: 30, price: 200, sessions: 2,
    });
    await server.stop();

    // an empty database must not silently replace that data
    await assert.rejects(createStorage({ config: { databaseUrl: url }, redis }), /migrate:postgres/);

    storage = await connectPostgres(url);
    // ioredis-mock's SCAN ignores the key prefix, so scan with it here
    const source = {
      get: (key) => redis.get(key),
      set: (key, value) => redis.set(key, value),
      scan: async () => ['0', ['patient-profile:pg-patient']],
    };
    await migrate({ redis: source, target: storage, log: () => {} });
    await assert.rejects(migrate({ redis: source, target: storage, log: () => {} }), /already has records/);
    assert.ok(await redis.get('patient-portal:v1'));
  });

  it('serves the migrated records and keeps new changes across a restart', async () => {
    server = await start(redis, storage);
    const list = (await server.call('patient', '/api/patient/appointments')).json.items;
    assert.equal(list.length, 1);
    assert.deepEqual((await server.call('patient', '/api/patient/medical')).json.medical.allergies, ['Latex']);
    assert.equal((await server.call('patient', '/api/patient/profile')).json.profile.phone, '123');

    assert.equal((await book('patient', workday(6), '10:00 AM')).status, 201);
    const cancel = await server.call('patient', `/api/patient/appointments/${list[0].id}`, 'PATCH', { action: 'cancel' });
    assert.equal(cancel.status, 200);
    await server.stop();

    await storage.close();
    storage = await connectPostgres(url);
    server = await start(redis, storage);
    const after = (await server.call('patient', '/api/patient/appointments')).json.items;
    assert.equal(after.length, 2);
    assert.equal(after.filter((a) => a.status === 'canceled').length, 1);
    assert.ok((await server.call('manager', '/api/manager/treatments')).json.items.some((t) => t.name === 'Peel'));
  });

  it('keeps admin branches, base prices and targets in the database', async () => {
    ACCOUNTS.admin = { uid: 'pg-admin', email: 'admin@test.com', role: 'admin' };
    const branch = await server.call('admin', '/api/admin/branches', 'POST', {
      name: 'PG Branch', city: 'Jeddah', region: 'KSA', address: 'Road 1',
    });
    assert.equal(branch.status, 201);
    assert.equal(
      (await server.call('admin', '/api/admin/treatments/hair-prp', 'PATCH', { price: 999 })).status,
      200
    );
    assert.equal(
      (await server.call('admin', '/api/admin/branches/br-dubai/quotas/hair-prp', 'PUT', { target: 12 })).status,
      200
    );
    await server.stop();
    await storage.close();
    storage = await connectPostgres(url);
    server = await start(redis, storage);
    const branches = (await server.call('admin', '/api/admin/branches')).json.items;
    assert.ok(branches.some((b) => b.name === 'PG Branch'));
    assert.equal(branches.length, 11);
    const catalog = (await server.call('admin', '/api/admin/treatments')).json.items;
    assert.equal(catalog.find((t) => t.id === 'hair-prp').price, 999);
    assert.equal(catalog.length, 5);
    assert.equal((await server.call('admin', '/api/admin/branches/br-dubai')).json.item.quotas[0].target, 12);
  });

  it('removes a deleted patient from the database', async () => {
    ACCOUNTS.leaver = { uid: 'pg-leaver', email: 'l@test.com', name: 'PG Leaver', role: 'patient' };
    users.deleteUser = async () => {};
    assert.equal((await book('leaver', workday(12), '09:00 AM')).status, 201);
    await server.call('leaver', '/api/patient/medical', 'PUT', { allergies: ['Nickel'], medications: [] });
    await server.call('leaver', '/api/patient/profile', 'PUT', {
      name: 'PG Leaver', region: 'UAE', gender: 'Male', phone: '999',
    });
    ACCOUNTS.leaver.authTime = Math.floor(Date.now() / 1000);
    assert.equal((await server.call('leaver', '/api/patient/account', 'DELETE')).status, 200);

    assert.equal(await storage.getProfile('pg-leaver'), null);
    const stored = JSON.stringify(await storage.load());
    assert.ok(!/pg-leaver|PG Leaver|Nickel/.test(stored));
    assert.match(stored, /Deleted patient/);
  });

  it('lets the database refuse a second booking of the same slot', async () => {
    const state = await storage.load();
    const [uid, list] = Object.entries(state.appointments)[0];
    const live = list.find((a) => a.status !== 'canceled');
    state.appointments[uid] = [...list, { ...live, id: 'apt-clash' }];
    await assert.rejects(storage.save(state), (error) => error.code === '23505');
    const reloaded = await storage.load();
    assert.ok(!Object.values(reloaded.appointments).flat().some((a) => a.id === 'apt-clash'));
  });

  it('reports a failed save instead of pretending it worked', async () => {
    const realSave = storage.save;
    storage.save = async () => {
      throw new Error('connection lost');
    };
    const date = workday(9);
    const failed = await book('other', date, '11:00 AM');
    assert.equal(failed.status, 503);
    assert.equal(failed.json.error, 'SAVE_FAILED');
    // and nothing is left behind in memory
    assert.equal((await server.call('other', '/api/patient/appointments')).json.items.length, 0);
    storage.save = realSave;
    assert.equal((await book('other', date, '11:00 AM')).status, 201);
  });

  it('refuses to start a second API instance on the same database', async () => {
    await assert.rejects(connectPostgres(url), /Another API instance/);
    // the first instance is unaffected
    assert.equal((await server.call('other', '/api/patient/appointments')).status, 200);
  });

  it('keeps the audit log in its own table', async () => {
    const { createAudit } = require('../src/platform');
    const audit = createAudit(redis, storage.audit);
    await audit.record({ uid: 'u1', email: 'a@test.com', role: 'doctor' }, 'doctor.read-appointment', { target: 'apt-1' });
    const rows = await audit.list(5);
    assert.equal(rows[0].action, 'doctor.read-appointment');
    assert.equal(rows[0].target, 'apt-1');
    assert.equal(rows[0].actorEmail, 'a@test.com');
    assert.match(rows[0].at, /^20\d\d-/);
  });

  it('keeps uploaded files in the database and still reads older ones from Redis', async () => {
    const { createFileStore } = require('../src/storage/fileStore');
    const files = await createFileStore({ config: { firebase: {} }, redis, storage });
    assert.equal(files.kind, 'postgres');
    const bytes = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x00, 0xff, 0x10]);
    await files.put('document', 'doc-1', bytes.toString('base64'), 'application/pdf');
    assert.equal(await files.get('document', 'doc-1'), bytes.toString('base64'));
    assert.equal(await redis.get('patient-doc:doc-1'), null, 'not written to Redis');
    await redis.set('patient-doc:old-1', 'b2xk');
    assert.equal(await files.get('document', 'old-1'), 'b2xk');
    await files.remove('document', 'doc-1');
    assert.equal(await files.get('document', 'doc-1'), null);
  });

  it('keeps small named documents (super console issues) in the database', async () => {
    assert.equal(await storage.kv.get('super:issues:v1'), null);
    await storage.kv.set('super:issues:v1', [{ id: 'i1', title: 'Broken link' }]);
    await storage.kv.set('super:issues:v1', [{ id: 'i1', title: 'Broken link' }, { id: 'i2', title: 'Slow' }]);
    assert.deepEqual((await storage.kv.get('super:issues:v1')).map((x) => x.id), ['i1', 'i2']);
  });

  it('gives exactly one of 6 simultaneous bookings the same slot', async () => {
    const tokens = ['patient', 'other', 'manager'];
    for (let n = 0; n < 3; n += 1) {
      ACCOUNTS['racer' + n] = { uid: 'pg-racer-' + n, email: 'racer' + n + '@test.com', name: 'Racer ' + n, role: 'patient' };
      tokens.push('racer' + n);
    }
    const date = workday(20);
    const results = await Promise.all(
      ['patient', 'other', 'racer0', 'racer1', 'racer2', 'racer0'].map((who) => book(who, date, '03:00 PM', 'laser-hair-removal', 'dr-sarah-malik'))
    );
    const won = results.filter((r) => r.status === 201);
    const lost = results.filter((r) => r.status !== 201);
    assert.equal(won.length, 1, JSON.stringify(results.map((r) => r.status)));
    assert.ok(lost.every((r) => r.json.error === 'SLOT_UNAVAILABLE'), JSON.stringify(lost.map((r) => [r.status, r.json.error])));
    // and the database holds exactly one active booking for that slot
    const rows = Object.values((await storage.load()).appointments).flat()
      .filter((a) => a.doctorId === 'dr-sarah-malik' && a.date === date && a.time === '03:00 PM' && a.status !== 'canceled');
    assert.equal(rows.length, 1);
  });
});
