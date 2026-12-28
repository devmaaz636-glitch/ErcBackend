const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const Redis = require('ioredis-mock');
const { createApp } = require('../src/app');

const ACCOUNTS = {
  boss: { uid: 's1', email: 'boss@test.com', role: 'super_admin' },
  admin: { uid: 'a1', email: 'admin@test.com', role: 'admin' },
  patient: { uid: 'p1', email: 'noor@test.com', name: 'Noor Ali', role: 'patient' },
};

const people = {
  super_admin: [{ uid: 's1', name: 'Boss', email: 'boss@test.com', disabled: false, lastSignIn: '2026-12-01T08:00:00.000Z' }],
  admin: [],
  clinic_manager: [],
  doctor: [],
  patient: [{ uid: 'p1', name: 'Noor Ali', email: 'noor@test.com', disabled: false, lastSignIn: '2026-12-02T08:00:00.000Z' }],
};

const users = {
  verifyIdToken: async (token) => {
    if (!ACCOUNTS[token]) throw new Error('bad');
    return { ...ACCOUNTS[token] };
  },
  listStaff: async (role) => (people[role] || []).map((item) => ({ ...item })),
  getUserEmail: async (uid) => (uid === 'p1' ? 'noor@test.com' : ''),
  setDisabled: async (uid, disabled) => {
    for (const list of Object.values(people)) {
      const found = list.find((item) => item.uid === uid);
      if (found) found.disabled = disabled;
    }
  },
  setName: async (uid, name) => {
    for (const list of Object.values(people)) {
      const found = list.find((item) => item.uid === uid);
      if (found) found.name = name;
    }
  },
  setManagerBranch: async (uid, branchId) => {
    const found = people.clinic_manager.find((item) => item.uid === uid);
    if (found) found.branchId = branchId;
  },
  createAdmin: async ({ email, name }) => {
    const item = { uid: `ad-${email}`, name, email, disabled: false, lastSignIn: null, branchId: null };
    people.admin.push(item);
    return { ...item };
  },
  createSuper: async ({ email, name }) => {
    const item = { uid: `su-${email}`, name, email, disabled: false, lastSignIn: null };
    people.super_admin.push(item);
    return { ...item };
  },
  createManager: async ({ email, name, branchId }) => {
    const item = { uid: `mg-${email}`, name, email, branchId, disabled: false, lastSignIn: null };
    people.clinic_manager.push(item);
    return { ...item };
  },
  createDoctor: async ({ email, name, doctorId, branchId }) => {
    const item = { uid: `dc-${email}`, name, email, doctorId, branchId, disabled: false, lastSignIn: null };
    people.doctor.push(item);
    return { ...item };
  },
  deleteUser: async (uid) => {
    for (const role of Object.keys(people)) {
      people[role] = people[role].filter((item) => item.uid !== uid);
    }
  },
  passwordSetupLink: async (email) => `https://example.test/?for=${email}`,
};

const redis = new Redis({ keyPrefix: 'super:' });
let server;

function workday(min) {
  const date = new Date();
  date.setDate(date.getDate() + min);
  if (date.getDay() === 0) date.setDate(date.getDate() + 1);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

async function start() {
  const app = createApp({
    redis,
    mailer: { sendMail: async () => {} },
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
  const json = await res.json();
  return { status: res.status, json };
}

describe('super admin console', () => {
  let booking;

  before(async () => {
    server = await start();
  });
  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await redis.quit();
  });

  it('stays closed to patients, doctors and head-office admins', async () => {
    assert.equal((await call('patient', '/api/super/home')).status, 403);
    assert.equal((await call('admin', '/api/super/patients')).status, 403);
    assert.equal((await call('admin', '/api/super/issues', 'POST', { title: 'Nope' })).status, 403);
  });

  it('lists a real patient, their record, and keeps medical data off the admin API', async () => {
    await call('patient', '/api/patient/profile', 'PUT', {
      name: 'Noor Ali',
      region: 'UAE',
      gender: 'Female',
      phone: '+971500000000',
    });
    await call('patient', '/api/patient/medical', 'PUT', {
      allergies: ['Latex'],
      medications: [{ name: 'Vitamin D', frequency: 'Daily' }],
    });
    const created = await call('patient', '/api/patient/appointments', 'POST', {
      treatmentId: 'laser-hair-removal',
      doctorId: 'dr-ahmed-khan',
      date: workday(4),
      time: '09:00 AM',
    });
    assert.equal(created.status, 201);
    booking = created.json.item;

    const listed = await call('boss', '/api/super/patients');
    assert.equal(listed.status, 200);
    const row = listed.json.items.find((item) => item.id === 'p1');
    assert.equal(row.name, 'Noor Ali');
    assert.equal(row.region, 'UAE');
    assert.equal(row.phone, '+971500000000');
    assert.equal(row.appointments, 1);

    const detail = await call('boss', '/api/super/patients/p1');
    assert.equal(detail.json.item.email, 'noor@test.com');
    assert.equal(detail.json.item.gender, 'Female');
    assert.deepEqual(detail.json.item.medical.allergies, ['Latex']);
    assert.equal(detail.json.item.medical.medications[0].name, 'Vitamin D');
    assert.equal(detail.json.item.appointments[0].id, booking.id);
    assert.match(detail.json.item.branchName, /Dubai/);
    assert.ok(detail.json.item.activity.length >= 1);

    const adminList = await call('admin', '/api/admin/appointments');
    assert.equal(adminList.status, 200);
    for (const key of ['patientUid', 'phone', 'email', 'allergies', 'medications']) {
      assert.ok(!(key in adminList.json.items[0]), key);
    }
    const own = await call('patient', '/api/patient/appointments');
    assert.equal(own.json.items[0].id, booking.id);
    assert.equal((await call('boss', '/api/super/patients/missing')).status, 404);
  });

  it('tracks an issue on the patient, the doctor, the branch and the appointment', async () => {
    const made = await call('boss', '/api/super/issues', 'POST', {
      title: 'Complaint about the visit time',
      body: 'Arrived and the clinic had no record of the booking.',
      subjectType: 'patient',
      subjectId: 'p1',
      priority: 'high',
    });
    assert.equal(made.status, 201);
    assert.equal(made.json.item.status, 'open');
    assert.equal(made.json.item.branchName.length > 0, true);

    const patient = await call('boss', '/api/super/patients/p1');
    assert.equal(patient.json.item.tracking.open, 1);
    assert.equal(patient.json.item.tracking.resolved, 0);

    const doctors = await call('boss', '/api/super/doctors');
    assert.equal(doctors.json.items.some((item) => item.id === 'dr-ahmed-khan'), false);
    assert.equal((await call('boss', '/api/super/doctors/dr-ahmed-khan')).status, 404);
    assert.equal((await call('boss', '/api/super/branches')).json.items.some((item) => item.id === 'br-dubai'), false);
    assert.equal((await call('boss', '/api/super/branches/br-dubai')).status, 404);
    const created = await call('boss', '/api/admin/branches', 'POST', {
      name: 'ERC Web Branch', city: 'Riyadh', region: 'KSA', address: 'King Fahd Road',
    });
    assert.equal(created.status, 201);
    assert.equal(created.json.item.seeded, false);
    assert.ok((await call('boss', '/api/super/branches')).json.items.some((item) => item.name === 'ERC Web Branch'));
    const catalog = await call('patient', '/api/patient/catalog?branchId=br-dubai');
    assert.ok(catalog.json.doctors.some((item) => item.id === 'dr-ahmed-khan'));
    assert.equal('seeded' in (catalog.json.doctors[0] || {}), false);
    assert.ok(catalog.json.clinics.some((item) => item.branchId === 'br-dubai'));

    const resolved = await call('boss', `/api/super/issues/${made.json.item.id}`, 'PATCH', { status: 'resolved' });
    assert.equal(resolved.json.item.status, 'resolved');
    assert.equal((await call('boss', '/api/super/patients/p1')).json.item.tracking.resolved, 1);
    assert.equal((await call('boss', '/api/super/patients/p1')).json.item.tracking.open, 0);

    const onAppointment = await call('boss', '/api/super/issues', 'POST', {
      title: 'Appointment was not on the doctor list',
      subjectType: 'appointment',
      subjectId: booking.id,
    });
    assert.equal(onAppointment.status, 201);
    const looked = await call('boss', `/api/super/appointments/${booking.id}`);
    assert.equal(looked.json.item.patientUid, 'p1');
    assert.equal(looked.json.item.issues.length, 1);
    assert.equal((await call('boss', '/api/super/doctors/dr-ahmed-khan')).status, 404);
    assert.equal((await call('boss', '/api/super/issues', 'POST', { title: 'x', subjectType: 'patient', subjectId: 'nobody' })).status, 400);
  });

  it('opens a patient document only for a super admin', async () => {
    const uploaded = await call('patient', '/api/patient/documents', 'POST', {
      appointmentId: booking.id,
      name: 'consent.png',
      mimeType: 'image/png',
      data: Buffer.from('89504e470d0a1a0a00', 'hex').toString('base64'),
    });
    assert.equal(uploaded.status, 201);
    const file = await call('boss', `/api/super/documents/p1/${uploaded.json.item.id}`);
    assert.equal(file.status, 200);
    assert.equal(file.json.data, Buffer.from('89504e470d0a1a0a00', 'hex').toString('base64'));
    assert.equal((await call('patient', `/api/super/documents/p1/${uploaded.json.item.id}`)).status, 403);
    assert.equal((await call('admin', `/api/super/documents/p1/${uploaded.json.item.id}`)).status, 403);
  });

  it('builds downloadable reports and keeps issues after a restart', async () => {
    const issues = await call('boss', '/api/super/reports/issues');
    assert.equal(issues.status, 200);
    assert.match(issues.json.csv, /Complaint about the visit time/);
    assert.ok(issues.json.filename.endsWith('.csv'));
    const operations = await call('boss', '/api/super/reports/operations');
    assert.match(operations.json.csv, /ERC Web Branch/);
    assert.equal(/Dubai/.test(operations.json.csv), false);
    assert.equal((await call('boss', '/api/super/reports/nope')).status, 404);

    const home = await call('boss', '/api/super/home');
    assert.equal(home.status, 200);
    assert.equal(home.json.services.api, true);
    assert.ok(home.json.accounts.patients >= 1);
    assert.ok(home.json.unresolved.some((item) => item.title === 'Appointment was not on the doctor list'));

    await new Promise((resolve) => server.close(resolve));
    server = await start();
    const again = await call('boss', '/api/super/issues');
    assert.ok(again.json.items.some((item) => item.title === 'Complaint about the visit time'));
    assert.equal((await call('patient', '/api/patient/appointments')).json.items[0].id, booking.id);
  });

  it('will not disable the last super admin and can mail a password link', async () => {
    const blocked = await call('boss', '/api/super/access/s1', 'PATCH', { disabled: true });
    assert.equal(blocked.status, 400);
    assert.equal(people.super_admin[0].disabled, false);
    const link = await call('boss', '/api/super/access/s1/password-link', 'POST');
    assert.equal(link.status, 200);
    assert.equal(link.json.emailed, true);
    assert.equal((await call('boss', '/api/super/access/missing', 'PATCH', { disabled: true })).status, 404);
  });

  it('logs every kind of issue and invites, edits and deletes any staff role', async () => {
    assert.equal((await call('patient', '/api/super/people')).status, 403);
    assert.equal((await call('admin', '/api/super/people')).status, 403);

    const application = await call('boss', '/api/super/issues', 'POST', {
      title: 'Application will not load the home screen',
      subjectType: 'application',
      priority: 'high',
    });
    assert.equal(application.status, 201);
    assert.equal(application.json.item.subjectName, 'Application');
    assert.equal((await call('boss', '/api/super/issues', 'POST', {
      title: 'Manager cannot open the roster',
      subjectType: 'clinic_manager',
    })).status, 400);

    const aboutUser = await call('boss', '/api/super/issues', 'POST', {
      title: 'Patient cannot reset the password',
      subjectType: 'user',
      subjectId: 'p1',
    });
    assert.equal(aboutUser.status, 201);
    const edited = await call('boss', `/api/super/issues/${aboutUser.json.item.id}`, 'PATCH', {
      title: 'Patient cannot reset the password link',
      body: 'The reset email never arrives.',
    });
    assert.equal(edited.status, 200);
    assert.equal(edited.json.item.title, 'Patient cannot reset the password link');

    const removed = await call('boss', `/api/super/issues/${application.json.item.id}`, 'DELETE');
    assert.equal(removed.status, 200);
    const list = await call('boss', '/api/super/issues');
    assert.equal(list.json.items.some((item) => item.id === application.json.item.id), false);
    assert.ok(list.json.subjects.users.some((item) => item.id === 'p1'));
    assert.equal((await call('admin', `/api/super/issues/${aboutUser.json.item.id}`, 'DELETE')).status, 403);

    const makeSuper = await call('boss', '/api/super/people', 'POST', { role: 'super_admin', name: 'Eve Super', email: 'eve@test.com' });
    assert.equal(makeSuper.status, 403);
    assert.equal(makeSuper.json.error, 'SUPER_ADMIN_CLI_ONLY');

    const invited = await call('boss', '/api/super/people', 'POST', {
      role: 'admin',
      name: 'Hana Admin',
      email: 'hana@test.com',
    });
    assert.equal(invited.status, 201);
    assert.equal(invited.json.emailed, true);
    const renamed = await call('boss', `/api/super/people/${invited.json.item.uid}`, 'PATCH', { name: 'Hana Nabil' });
    assert.equal(renamed.status, 200);
    assert.equal(renamed.json.item.name, 'Hana Nabil');
    assert.equal((await call('boss', `/api/super/people/${invited.json.item.uid}`, 'DELETE')).status, 200);
    assert.equal((await call('boss', '/api/super/people')).json.items.some((item) => item.email === 'hana@test.com'), false);

    let branches = (await call('boss', '/api/super/branches')).json.items;
    if (!branches.length) {
      const created = await call('boss', '/api/admin/branches', 'POST', {
        name: 'ERC People Branch', city: 'Jeddah', region: 'KSA', address: 'Main Road',
      });
      assert.equal(created.status, 201);
      branches = (await call('boss', '/api/super/branches')).json.items;
    }
    const doctor = await call('boss', '/api/super/people', 'POST', {
      role: 'doctor',
      name: 'Dr Lina',
      email: 'lina@test.com',
      branchId: branches[0].id,
      specialty: 'Dermatology',
    });
    assert.equal(doctor.status, 201);
    const roster = await call('boss', '/api/super/people');
    assert.ok(roster.json.items.some((item) => item.email === 'lina@test.com' && item.role === 'doctor'));
    assert.ok(roster.json.branches.some((item) => /Dubai/i.test(item.name)));
    assert.ok(roster.json.branches.some((item) => item.name === 'ERC Web Branch'));
    assert.equal((await call('boss', `/api/super/people/${doctor.json.item.uid}`, 'DELETE')).status, 200);
    assert.equal((await call('boss', '/api/super/people/s1', 'DELETE')).status, 400);
    assert.ok((await call('boss', '/api/super/people')).json.items.some((item) => item.uid === 's1'));
    assert.equal((await call('boss', '/api/super/notifications')).status, 200);
  });
});
