const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createApp } = require('../src/app');

function mockRedis() {
  const values = new Map();
  return {
    ping: async () => 'PONG',
    get: async (key) => values.get(key) || null,
    set: async (key, value) => {
      values.set(key, String(value));
      return 'OK';
    },
    del: async (key) => (values.delete(key) ? 1 : 0),
    incr: async () => 1,
    expire: async () => 1,
    quit: async () => 'OK',
  };
}

function request(server, { method = 'GET', path, token, body }) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request(
      {
        host: '127.0.0.1',
        port: server.address().port,
        path,
        method,
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(payload
            ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
            : {}),
        },
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => {
          data += chunk;
        });
        res.on('end', () => {
          let json = null;
          try {
            json = JSON.parse(data || '{}');
          } catch {
            json = { raw: data };
          }
          resolve({ status: res.statusCode, json });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe('clinic API routes', () => {
  let server;

  before(async () => {
    const app = createApp({
      redis: mockRedis(),
      mailer: { sendMail: async () => ({}) },
      users: {
        verifyIdToken: async (token) => {
          if (token === 'test-token') return { uid: 'u1', email: 'admin@test.com', role: 'admin' };
          if (token === 'manager-token') {
            return {
              uid: 'u2',
              email: 'manager@test.com',
              role: 'clinic_manager',
              branchId: 'br-dubai',
              clinicId: 'br-dubai',
            };
          }
          if (token === 'patient-token') {
            return { uid: 'patient-u1', email: 'patient@test.com', name: 'Test Patient', role: 'patient' };
          }
          throw new Error('bad token');
        },
      },
      config: {
        trustProxy: 0,
        otpSecret: 'test-otp-secret-16+',
        reset: {
          codeLength: 6,
          codeTtlSeconds: 600,
          resendCooldownSeconds: 60,
          maxSendsPerHour: 5,
          maxVerifyAttempts: 5,
          resetTokenTtlSeconds: 900,
          maxRequestsPerIpPerHour: 30,
          maxVerifiesPerIpPerHour: 60,
        },
      },
    });
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  it('rejects unauthenticated clinic dashboard', async () => {
    const res = await request(server, { path: '/api/clinic/dashboard' });
    assert.equal(res.status, 401);
  });

  it('returns dashboard, appointments, branches, managers', async () => {
    const token = 'test-token';
    const dash = await request(server, { path: '/api/clinic/dashboard', token });
    assert.equal(dash.status, 200);
    assert.ok(dash.json.stats?.length);

    const appts = await request(server, { path: '/api/clinic/appointments', token });
    assert.equal(appts.status, 200);
    assert.ok(appts.json.items?.length);

    const firstId = appts.json.items[0].id;
    const one = await request(server, { path: `/api/clinic/appointments/${firstId}`, token });
    assert.equal(one.status, 200);
    assert.equal(one.json.item.id, firstId);

    const branches = await request(server, { path: '/api/clinic/branches', token });
    assert.equal(branches.status, 200);
    const branchId = branches.json.items[0].id;
    const branch = await request(server, { path: `/api/clinic/branches/${branchId}`, token });
    assert.equal(branch.status, 200);
    assert.ok(branch.json.item.stats);

    const managers = await request(server, { path: '/api/clinic/managers', token });
    assert.equal(managers.status, 200);
    const mgrId = managers.json.items[0].id;
    const mgr = await request(server, { path: `/api/clinic/managers/${mgrId}`, token });
    assert.equal(mgr.status, 200);
    assert.ok(mgr.json.item.clinic);
  });

  it('scopes manager data and blocks admin clinic routes', async () => {
    const token = 'manager-token';
    const profile = await request(server, { path: '/api/me', token });
    assert.equal(profile.status, 200);
    assert.equal(profile.json.user.role, 'clinic_manager');
    assert.equal(profile.json.user.branchId, 'br-dubai');

    // Nothing is invented: a request exists only once a patient books.
    const empty = await request(server, { path: '/api/manager/dashboard', token });
    assert.equal(empty.json.pendingApprovals, 0);
    assert.deepEqual(empty.json.appointmentRequests, []);
    const booking = await request(server, {
      method: 'POST', path: '/api/patient/appointments', token: 'patient-token',
      body: { treatmentId: 'laser-hair-removal', doctorId: 'dr-sarah-malik', date: '2027-01-05', time: '09:00 AM' },
    });
    assert.equal(booking.status, 201);

    const dashboard = await request(server, { path: '/api/manager/dashboard', token });
    assert.equal(dashboard.status, 200);
    assert.equal(dashboard.json.clinic.id, 'br-dubai');
    assert.ok(dashboard.json.doctors.length > 0);
    assert.ok(dashboard.json.doctors.every((doctor) => doctor.branchId === 'br-dubai'));
    assert.ok(
      dashboard.json.appointments.every(
        (appointment) => !appointment.branchId || appointment.branchId === 'br-dubai'
      )
    );
    assert.ok(Number(dashboard.json.pendingApprovals) >= 1);
    assert.ok(
      (dashboard.json.appointmentRequests || []).every(
        (request) => request.status === 'pending' && request.branchId === 'br-dubai'
      )
    );
    assert.equal(
      dashboard.json.pendingApprovals,
      (dashboard.json.appointmentRequests || []).length
    );
    assert.ok(dashboard.json.treatments.every((treatment) => 'quota' in treatment));

    const appointments = await request(server, { path: '/api/manager/appointments', token });
    assert.equal(appointments.status, 200);
    assert.ok(appointments.json.items.every((appointment) => appointment.branchId === 'br-dubai'));

    const doctors = await request(server, { path: '/api/manager/doctors', token });
    assert.equal(doctors.status, 200);
    assert.ok(doctors.json.items.length > 0);
    assert.ok(doctors.json.items.every((doctor) => doctor.branchId === 'br-dubai'));

    const treatments = await request(server, { path: '/api/manager/treatments', token });
    assert.equal(treatments.status, 200);
    assert.ok(treatments.json.items.length);

    const patients = await request(server, { path: '/api/manager/patients', token });
    assert.equal(patients.status, 200);
    assert.ok(Array.isArray(patients.json.items));

    const alerts = await request(server, { path: '/api/manager/alerts', token });
    assert.equal(alerts.status, 200);
    assert.ok(Array.isArray(alerts.json.items));

    const requests = await request(server, { path: '/api/manager/appointment-requests', token });
    assert.equal(requests.status, 200);
    assert.ok(requests.json.items.length >= 1);
    assert.ok(requests.json.items.every((item) => item.branchId === 'br-dubai'));
    const requestId = requests.json.items.find((item) => item.status === 'pending')?.id
      || requests.json.items[0].id;
    const requestDetail = await request(server, {
      path: `/api/manager/appointment-requests/${requestId}`,
      token,
    });
    assert.equal(requestDetail.status, 200);

    const rescheduled = await request(server, {
      method: 'PATCH',
      path: `/api/manager/appointment-requests/${requestId}`,
      token,
      body: { action: 'reschedule', requestedDate: '2027-01-08', requestedTime: '10:00 AM' },
    });
    assert.equal(rescheduled.status, 200);
    assert.equal(rescheduled.json.item.status, 'rescheduled');
    assert.equal(rescheduled.json.item.requestedDate, '2027-01-08');

    const adminDashboard = await request(server, { path: '/api/clinic/dashboard', token });
    assert.equal(adminDashboard.status, 403);
    const adminManagers = await request(server, { path: '/api/clinic/managers', token });
    assert.equal(adminManagers.status, 403);
  });

  it('persists a patient booking and scopes appointment actions to that patient', async () => {
    const token = 'patient-token';
    const catalog = await request(server, { path: '/api/patient/catalog', token });
    assert.equal(catalog.status, 200);
    assert.ok(catalog.json.treatments.length > 0);

    const treatment = catalog.json.treatments.find((item) => item.department === 'Laser Treatments');
    const doctor = catalog.json.doctors.find((item) => item.department === treatment.department);
    const availability = await request(server, {
      path: `/api/patient/availability?doctorId=${doctor.id}&date=2027-01-04`,
      token,
    });
    assert.equal(availability.status, 200);
    assert.ok(availability.json.slots.length > 0);

    const created = await request(server, {
      method: 'POST', path: '/api/patient/appointments', token,
      body: { treatmentId: treatment.id, doctorId: doctor.id, date: '2027-01-04', time: availability.json.slots[0] },
    });
    assert.equal(created.status, 201);
    assert.equal(created.json.item.patientUid, 'patient-u1');

    const appointments = await request(server, { path: '/api/patient/appointments', token });
    assert.equal(appointments.status, 200);
    assert.ok(appointments.json.items.some((item) => item.id === created.json.item.id));

    const cancelled = await request(server, {
      method: 'PATCH', path: `/api/patient/appointments/${created.json.item.id}`, token,
      body: { action: 'cancel', reason: 'Unable to attend' },
    });
    assert.equal(cancelled.status, 200);
    assert.equal(cancelled.json.item.status, 'canceled');
  });

  it('saves and returns only the authenticated patient profile', async () => {
    const token = 'patient-token';
    const saved = await request(server, {
      method: 'PUT',
      path: '/api/patient/profile',
      token,
      body: {
        name: 'Test Patient',
        region: 'UAE',
        gender: 'Female',
        phone: '+971500000000',
      },
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.json.profile.region, 'UAE');
    assert.equal(saved.json.profile.gender, 'Female');

    const profile = await request(server, { path: '/api/patient/profile', token });
    assert.equal(profile.status, 200);
    assert.equal(profile.json.profile.phone, '+971500000000');

    const me = await request(server, { path: '/api/me', token });
    assert.equal(me.status, 200);
    assert.equal(me.json.user.region, 'UAE');
    assert.equal(me.json.user.gender, 'Female');

    const invalid = await request(server, {
      method: 'PUT',
      path: '/api/patient/profile',
      token,
      body: { region: 'Mars', gender: 'Female' },
    });
    assert.equal(invalid.status, 400);

    const unauthenticated = await request(server, {
      method: 'PUT',
      path: '/api/patient/profile',
      body: { region: 'UAE', gender: 'Female' },
    });
    assert.equal(unauthenticated.status, 401);
  });
});
