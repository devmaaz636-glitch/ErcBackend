const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const Redis = require('ioredis-mock');
const { createApp } = require('../src/app');

const ACCOUNTS = {
  patient: { uid: 'ma-patient', email: 'map@test.com', name: 'Medical Access Patient', role: 'patient' },
  doctor: { uid: 'ma-doctor', email: 'ercdoctor@gmail.com', role: 'doctor', doctorId: 'dr-ahmed-khan', branchId: 'br-dubai' },
};
let server;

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

const key = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
function workday(min) {
  const d = new Date();
  d.setDate(d.getDate() + min);
  if (d.getDay() === 0) d.setDate(d.getDate() + 1);
  return key(d);
}

describe('doctor access to medical records', () => {
  let appointment;
  before(async () => {
    const app = createApp({
      redis: new Redis({ keyPrefix: 'medical-access:' }),
      mailer: { sendMail: async () => ({}) },
      users: {
        verifyIdToken: async (token) => {
          if (ACCOUNTS[token]) return { ...ACCOUNTS[token] };
          throw new Error('bad token');
        },
      },
      config: { trustProxy: 0, otpSecret: 'test-otp-secret-16+', reset: {} },
    });
    await app.locals.ready;
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const date = workday(4);
    const slots = (await call('patient', `/api/patient/availability?doctorId=dr-ahmed-khan&date=${date}`)).json.slots;
    const booked = await call('patient', '/api/patient/appointments', 'POST', {
      treatmentId: 'laser-hair-removal',
      doctorId: 'dr-ahmed-khan',
      date,
      time: slots[0],
    });
    assert.equal(booked.status, 201);
    appointment = booked.json.item;
  });
  after(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  const edit = () =>
    call('doctor', '/api/doctor/patients/ma-patient/medical', 'PUT', { allergies: ['Latex'], medications: [] });

  it('cannot edit the record while the booking is only a request', async () => {
    assert.equal((await edit()).status, 404);
  });

  it('can edit it once the visit is confirmed', async () => {
    const confirmed = await call('doctor', `/api/doctor/appointments/${appointment.id}`, 'PATCH', { action: 'confirm' });
    assert.equal(confirmed.status, 200);
    assert.equal((await edit()).status, 200);
  });

  const upload = (body) =>
    call('patient', '/api/patient/documents', 'POST', { appointmentId: appointment.id, name: 'scan', ...body });
  const b64 = (hex) => Buffer.from(hex, 'hex').toString('base64');

  it('accepts a real PDF and a real PNG', async () => {
    assert.equal((await upload({ mimeType: 'application/pdf', data: Buffer.from('%PDF-1.4 x').toString('base64') })).status, 201);
    assert.equal((await upload({ mimeType: 'image/png', data: b64('89504e470d0a1a0a00') })).status, 201);
  });

  it('refuses files whose bytes do not match the label', async () => {
    assert.equal((await upload({ mimeType: 'application/pdf', data: Buffer.from('hello world').toString('base64') })).status, 400);
    assert.equal((await upload({ mimeType: 'image/png', data: Buffer.from('%PDF-1.4 x').toString('base64') })).status, 400);
    assert.equal((await upload({ mimeType: 'image/jpeg', data: b64('89504e470d0a1a0a00') })).status, 400);
    assert.equal((await upload({ name: 'n'.repeat(121), mimeType: 'application/pdf', data: Buffer.from('%PDF-1.4 x').toString('base64') })).status, 400);
  });

  it('loses edit access when the visit is cancelled', async () => {
    await call('doctor', `/api/doctor/appointments/${appointment.id}`, 'PATCH', { action: 'cancel', reason: 'Test' });
    assert.equal((await edit()).status, 404);
  });
});
