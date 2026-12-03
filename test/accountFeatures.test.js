const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const Redis = require('ioredis-mock');
const { createApp } = require('../src/app');
const { createBucketFileStore, createRedisFileStore } = require('../src/storage/fileStore');
const { migrateFiles } = require('../scripts/migrate-files');

/** The parts of a Cloud Storage bucket the file store uses. */
function fakeBucket() {
  const objects = new Map();
  const notFound = () => Object.assign(new Error('No such object'), { code: 404 });
  return {
    objects,
    file: (name) => ({
      save: async (buffer, options) => objects.set(name, { buffer, contentType: options.contentType }),
      download: async () => {
        if (!objects.has(name)) throw notFound();
        return [objects.get(name).buffer];
      },
      delete: async () => {
        if (!objects.delete(name)) throw notFound();
      },
    }),
  };
}

const now = () => Math.floor(Date.now() / 1000);
const ACCOUNTS = {
  admin: { uid: 'f-admin', email: 'admin@test.com', role: 'admin' },
  patient: { uid: 'f-patient', email: 'fp@test.com', name: 'Leaving Patient', role: 'patient' },
  manager: { uid: 'f-manager', email: 'fm@test.com', role: 'clinic_manager', branchId: 'br-dubai' },
};
const accounts = new Map();
const deleted = [];
const mails = [];
const users = {
  verifyIdToken: async (token) => {
    if (!ACCOUNTS[token]) throw new Error('bad token');
    return { ...ACCOUNTS[token] };
  },
  listStaff: async (role) =>
    role === 'doctor' ? [...accounts.values()].map((a) => ({ ...a })) : [],
  createDoctor: async ({ email, name, doctorId, branchId }) => {
    if ([...accounts.values()].some((a) => a.email === email)) {
      throw Object.assign(new Error('An account with this email already exists.'), { code: 'EMAIL_EXISTS' });
    }
    const uid = `doc-uid-${accounts.size + 1}`;
    accounts.set(uid, { uid, name, email, doctorId, branchId, disabled: false, lastSignIn: null });
    ACCOUNTS[uid] = { uid, email, role: 'doctor', doctorId, branchId };
  },
  setDisabled: async (uid, disabled) => Object.assign(accounts.get(uid), { disabled }),
  passwordSetupLink: async (email) => `https://example.test/setup?for=${email}`,
  deleteUser: async (uid) => deleted.push(uid),
};

const redis = new Redis({ keyPrefix: 'features:' });
const bucket = fakeBucket();
let server;

async function call(token, path, method = 'GET', body) {
  const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, json: await res.json() };
}

function workday(min) {
  const date = new Date();
  date.setDate(date.getDate() + min);
  if (date.getDay() === 0) date.setDate(date.getDate() + 1);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

const book = (token, doctorId, time = '09:00 AM') =>
  call(token, '/api/patient/appointments', 'POST', {
    treatmentId: 'laser-hair-removal',
    doctorId,
    date: workday(5),
    time,
  });

before(async () => {
  const app = createApp({
    redis,
    mailer: { sendMail: async (mail) => mails.push(mail) },
    users,
    config: { trustProxy: 0, otpSecret: 'test-otp-secret-16+', reset: {} },
    files: createBucketFileStore(bucket, createRedisFileStore(redis)),
  });
  await app.locals.ready;
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
});
after(() => server.close());

describe('doctor logins', () => {
  let doctorId;
  let doctorToken;

  it('lists doctors and invites one by email', async () => {
    const created = await call('manager', '/api/manager/doctors', 'POST', {
      name: 'Dr. New Person',
      specialty: 'Laser Specialist',
      department: 'Laser Treatments',
    });
    assert.equal(created.status, 201);
    doctorId = created.json.item.id;

    let row = (await call('admin', '/api/admin/doctors')).json.items.find((d) => d.id === doctorId);
    assert.equal(row.account, null);
    assert.equal(row.signsIn, false);

    const invited = await call('admin', `/api/admin/doctors/${doctorId}/login`, 'POST', { email: 'New@Test.com' });
    assert.equal(invited.status, 201);
    assert.equal(invited.json.emailed, true);
    assert.equal(invited.json.item.account.email, 'new@test.com');
    assert.match(mails.at(-1).text, /doctor account/);
    doctorToken = invited.json.item.account.uid;

    row = (await call('admin', '/api/admin/doctors')).json.items.find((d) => d.id === doctorId);
    assert.equal(row.email, 'new@test.com');
  });

  it('refuses a second login, a taken email and non-admins', async () => {
    const again = await call('admin', `/api/admin/doctors/${doctorId}/login`, 'POST', { email: 'other@test.com' });
    assert.equal(again.json.error, 'HAS_LOGIN');
    const taken = await call('admin', '/api/admin/doctors/dr-ahmed-khan/login', 'POST', { email: 'new@test.com' });
    assert.equal(taken.json.error, 'EMAIL_IN_USE');
    const forbidden = await call('manager', '/api/admin/doctors');
    assert.equal(forbidden.status, 403);
  });

  it('lets the invited doctor sign in to their own profile', async () => {
    const me = await call(doctorToken, '/api/doctor/me');
    assert.equal(me.status, 200);
    assert.match(JSON.stringify(me.json), /Dr\. New Person/);
  });

  it('hands confirmation back to the manager while the login is disabled', async () => {
    assert.equal((await book('patient', doctorId)).status, 201);
    const pending = async () =>
      (await call('manager', '/api/manager/appointment-requests')).json.items.find((a) => a.doctorId === doctorId);
    assert.equal((await pending()).canApprove, false);

    const off = await call('admin', `/api/admin/doctors/${doctorId}/login`, 'PATCH', { disabled: true });
    assert.equal(off.json.item.account.disabled, true);
    assert.equal(off.json.item.signsIn, false);
    assert.equal((await pending()).canApprove, true);

    const on = await call('admin', `/api/admin/doctors/${doctorId}/login`, 'PATCH', { disabled: false });
    assert.equal(on.json.item.account.disabled, false);
  });
});

describe('files in a storage bucket', () => {
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').toString('base64');

  it('saves pictures to the bucket and serves them back', async () => {
    const upload = await call('manager', '/api/images', 'POST', { data: png });
    assert.equal(upload.status, 201);
    const id = upload.json.url.split('/').pop();
    assert.equal(bucket.objects.get(`images/${id}`).contentType, 'image/png');
    assert.equal(await redis.get(`image:${id}`), null);
    const res = await fetch(`http://127.0.0.1:${server.address().port}${upload.json.url}`);
    assert.equal(Buffer.from(await res.arrayBuffer()).toString('base64'), png);
  });

  it('still serves files that are only in Redis, and migrates them', async () => {
    const id = '11111111-2222-3333-4444-555555555555';
    await redis.set(`image:${id}`, png);
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/images/${id}`);
    assert.equal(res.status, 200);

    const target = createBucketFileStore(bucket);
    // ioredis-mock's SCAN ignores the key prefix, so list the key here
    const source = {
      scan: async (_c, _m, pattern) => ['0', pattern === 'image:*' ? [`image:${id}`] : []],
      get: (key) => redis.get(key),
    };
    const totals = await migrateFiles({ redis: source, target, log: () => {} });
    assert.equal(totals.image, 1);
    assert.ok(bucket.objects.has(`images/${id}`));
    assert.ok(await redis.get(`image:${id}`), 'the Redis copy is kept');
  });
});

describe('patient account deletion', () => {
  let appointmentId;
  let documentId;

  before(async () => {
    await call('patient', '/api/patient/profile', 'PUT', {
      name: 'Leaving Patient', region: 'UAE', gender: 'Female', phone: '555-0100',
    });
    await call('patient', '/api/patient/medical', 'PUT', { allergies: ['Latex'], medications: [] });
    const booked = await book('patient', 'dr-ahmed-khan', '11:00 AM');
    assert.equal(booked.status, 201);
    appointmentId = booked.json.item.id;
    const upload = await call('patient', '/api/patient/documents', 'POST', {
      appointmentId,
      name: 'scan.pdf',
      mimeType: 'application/pdf',
      data: Buffer.from('%PDF-1.4 test').toString('base64'),
    });
    assert.equal(upload.status, 201);
    documentId = upload.json.item.id;
    assert.ok(bucket.objects.has(`documents/${documentId}`));
  });

  it('asks for a recent password entry first', async () => {
    ACCOUNTS.patient.authTime = now() - 3600;
    const res = await call('patient', '/api/patient/account', 'DELETE');
    assert.equal(res.status, 403);
    assert.equal(res.json.error, 'REAUTH_REQUIRED');
    assert.equal(deleted.length, 0);
  });

  it('is only for patients', async () => {
    assert.equal((await call('manager', '/api/patient/account', 'DELETE')).status, 403);
  });

  it('erases personal data and keeps anonymous clinic records', async () => {
    ACCOUNTS.patient.authTime = now();
    const res = await call('patient', '/api/patient/account', 'DELETE');
    assert.equal(res.status, 200);
    assert.ok(res.json.cancelled >= 1);
    assert.deepEqual(deleted, ['f-patient']);
    assert.ok(!bucket.objects.has(`documents/${documentId}`));
    assert.equal(await redis.get('patient-profile:f-patient'), null);

    const list = (await call('admin', '/api/admin/appointments')).json.items;
    const kept = list.find((a) => a.id === appointmentId);
    assert.equal(kept.patientName, 'Deleted patient');
    assert.equal(kept.status, 'canceled');
    assert.ok(!JSON.stringify(list).includes('Leaving Patient'));

    const stored = await redis.get('patient-portal:v1');
    assert.ok(!stored.includes('f-patient') && !stored.includes('Leaving Patient') && !stored.includes('Latex'));
    // the freed time can be booked again
    ACCOUNTS.other = { uid: 'f-other', email: 'fo@test.com', name: 'Other', role: 'patient' };
    assert.equal((await book('other', 'dr-ahmed-khan', '11:00 AM')).status, 201);
  });
});
