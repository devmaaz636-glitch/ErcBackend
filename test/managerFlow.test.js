const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const Redis = require('ioredis-mock');
const { createApp } = require('../src/app');

const ACCOUNTS = {
  patient: { uid: 'm-patient', email: 'mp@test.com', name: 'Manager Flow Patient', role: 'patient' },
  dubai: { uid: 'm-dubai', email: 'd@test.com', role: 'clinic_manager', branchId: 'br-dubai' },
  riyadh: { uid: 'm-riyadh', email: 'r@test.com', role: 'clinic_manager', branchId: 'br-riyadh' },
  doctor: { uid: 'm-doctor', email: 'ercdoctor@gmail.com', role: 'doctor', branchId: 'br-dubai' },
};
const redis = new Redis({ keyPrefix: 'manager-flow:' });
let server;

function buildServer() {
  const app = createApp({
    redis,
    mailer: { sendMail: async () => ({}) },
    users: {
      verifyIdToken: async (token) => {
        if (ACCOUNTS[token]) return { ...ACCOUNTS[token] };
        throw new Error('bad token');
      },
    },
    config: { trustProxy: 0, otpSecret: 'test-otp-secret-16+', reset: {} },
  });
  const next = http.createServer(app);
  return new Promise((resolve) => next.listen(0, '127.0.0.1', () => resolve(next)));
}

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

function workday(min) {
  const date = new Date();
  date.setDate(date.getDate() + min);
  if (date.getDay() === 0) date.setDate(date.getDate() + 1);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

const slots = async (doctorId, date) =>
  (await call('patient', `/api/patient/availability?doctorId=${doctorId}&date=${date}`)).json.slots;

describe('clinic manager flow', () => {
  let doctor;
  let treatment;
  let booking;

  before(async () => {
    server = await buildServer();
  });
  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await redis.quit();
  });

  it('starts with no invented data', async () => {
    const dash = (await call('riyadh', '/api/manager/dashboard')).json;
    assert.deepEqual(dash.doctors, []);
    assert.deepEqual(dash.appointmentRequests, []);
    assert.deepEqual(dash.treatments, []);
    assert.deepEqual((await call('riyadh', '/api/manager/patients')).json.items, []);
    assert.deepEqual((await call('dubai', '/api/manager/alerts')).json.items, []);
  });

  it('lets a manager add a doctor and price a treatment that patients then see', async () => {
    const created = await call('riyadh', '/api/manager/doctors', 'POST', {
      name: 'Dr. Riyadh Test',
      specialty: 'Laser Specialist',
      department: 'Laser Treatments',
      contact: { phone: '+966', email: 'riyadh.doc@test.com' },
    });
    assert.equal(created.status, 201);
    doctor = created.json.item;

    const added = await call('riyadh', '/api/manager/treatments', 'POST', {
      name: 'Carbon Peel',
      department: 'Laser Treatments',
      durationMin: 30,
      price: 420,
      sessions: 3,
    });
    assert.equal(added.status, 201);
    treatment = added.json.item;
    assert.equal(treatment.price, 420);
    assert.equal(treatment.currency, 'SAR');

    const catalog = (await call('patient', '/api/patient/catalog?branchId=br-riyadh')).json;
    assert.deepEqual(catalog.doctors.map((d) => d.id), [doctor.id]);
    assert.ok(catalog.doctors.every((d) => !('email' in d) && !('contact' in d)));
    const seen = catalog.treatments.find((t) => t.id === treatment.id);
    assert.equal(Math.round(seen.price * 1.05), 420);

    const dubai = (await call('patient', '/api/patient/catalog?branchId=br-dubai')).json;
    assert.ok(!dubai.treatments.some((t) => t.id === treatment.id));
    assert.ok(!dubai.doctors.some((d) => d.id === doctor.id));
  });

  it('shows a booking only to the clinic that owns the doctor', async () => {
    const date = workday(5);
    const wrongClinic = await call('patient', '/api/patient/appointments', 'POST', {
      treatmentId: treatment.id, doctorId: doctor.id, date, time: '09:00 AM', branchId: 'br-dubai',
    });
    assert.equal(wrongClinic.status, 400);
    const created = await call('patient', '/api/patient/appointments', 'POST', {
      treatmentId: treatment.id, doctorId: doctor.id, date, time: (await slots(doctor.id, date))[0], branchId: 'br-riyadh',
    });
    assert.equal(created.status, 201);
    booking = created.json.item;

    const requests = (await call('riyadh', '/api/manager/appointment-requests')).json;
    assert.equal(requests.counts.pending, 1);
    assert.equal(requests.items[0].canApprove, true);
    assert.equal((await call('dubai', '/api/manager/appointment-requests')).json.items.length, 0);
    assert.equal((await call('dubai', `/api/manager/appointment-requests/${booking.id}`)).status, 404);
    assert.equal((await call('riyadh', '/api/manager/patients')).json.items.length, 1);
  });

  it('lets the manager reschedule and confirm for a doctor without a login', async () => {
    const path = `/api/manager/appointment-requests/${booking.id}`;
    const date = workday(9);
    const moved = await call('riyadh', path, 'PATCH', {
      action: 'reschedule', requestedDate: date, requestedTime: (await slots(doctor.id, date))[0],
    });
    assert.equal(moved.status, 200);
    assert.equal(moved.json.item.status, 'rescheduled');
    const approved = await call('riyadh', path, 'PATCH', { action: 'approve' });
    assert.equal(approved.json.item.status, 'approved');
    assert.equal((await call('patient', '/api/patient/appointments')).json.items[0].status, 'upcoming');
  });

  it('leaves confirmation to a doctor who can sign in', async () => {
    const date = workday(6);
    const created = await call('patient', '/api/patient/appointments', 'POST', {
      treatmentId: 'laser-hair-removal', doctorId: 'dr-ahmed-khan', date, time: (await slots('dr-ahmed-khan', date))[1],
    });
    const path = `/api/manager/appointment-requests/${created.json.item.id}`;
    assert.equal((await call('dubai', path, 'PATCH', { action: 'approve' })).status, 400);
    assert.equal(
      (await call('doctor', `/api/doctor/appointments/${created.json.item.id}`, 'PATCH', { action: 'confirm' })).status,
      200
    );
    assert.equal((await call('dubai', path)).json.item.status, 'approved');
    const rejected = await call('dubai', path, 'PATCH', { action: 'reject', reason: 'Clinic closed' });
    assert.equal(rejected.json.item.status, 'rejected');
  });

  it('does not freeze the doctor list when a treatment is merely edited', async () => {
    const before = (await call('riyadh', `/api/manager/treatments/${treatment.id}`)).json.item;
    // exactly what the edit screens send back
    const edited = await call('riyadh', `/api/manager/treatments/${treatment.id}`, 'PATCH', {
      price: 430, doctorIds: before.doctorIds, department: before.department,
    });
    assert.equal(edited.status, 200);
    const later = (await call('riyadh', '/api/manager/doctors', 'POST', {
      name: 'Dr. Joined Later', specialty: 'Laser Specialist', department: 'Laser Treatments',
    })).json.item;
    const after = (await call('riyadh', `/api/manager/treatments/${treatment.id}`)).json.item;
    assert.ok(after.doctorIds.includes(later.id));

    // a hand-picked subset is still respected
    await call('riyadh', `/api/manager/treatments/${treatment.id}`, 'PATCH', { doctorIds: [doctor.id] });
    const limited = (await call('riyadh', `/api/manager/treatments/${treatment.id}`)).json.item;
    assert.deepEqual(limited.doctorIds, [doctor.id]);
    await call('riyadh', `/api/manager/doctors/${later.id}`, 'DELETE');
  });

  it('protects doctors who still have appointments and keeps changes after a restart', async () => {
    const blocked = await call('riyadh', `/api/manager/doctors/${doctor.id}`, 'DELETE');
    assert.equal(blocked.status, 400);
    assert.equal((await call('dubai', `/api/manager/doctors/${doctor.id}`, 'DELETE')).status, 404);
    await new Promise((resolve) => server.close(resolve));
    server = await buildServer();
    const doctors = (await call('riyadh', '/api/manager/doctors')).json.items;
    assert.deepEqual(doctors.map((d) => d.id), [doctor.id]);
    assert.ok((await call('riyadh', '/api/manager/treatments')).json.items.some((t) => t.id === treatment.id));
  });
});
