const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

// Stub firebase-admin so no network or credentials are needed.
let scans = 0;
const accounts = [
  { uid: 'm1', email: 'm1@x.test', displayName: 'Mina', customClaims: { role: 'clinic_manager', branchId: 'br-dubai' } },
  { uid: 'd1', email: 'd1@x.test', displayName: 'Dan', customClaims: { role: 'doctor', branchId: 'br-dubai', doctorId: 'doc-1' } },
  { uid: 'p1', email: 'p1@x.test', customClaims: { role: 'patient' } },
];
const fakeAuth = {
  async listUsers() {
    scans += 1;
    return { users: accounts.map((a) => ({ ...a, metadata: {} })), pageToken: undefined };
  },
  async getUserByEmail() { const e = new Error('nf'); e.code = 'auth/user-not-found'; throw e; },
  async createUser({ email, displayName }) {
    const user = { uid: `n${accounts.length}`, email, displayName, customClaims: {} };
    accounts.push(user);
    return user;
  },
  async setCustomUserClaims(uid, claims) { accounts.find((a) => a.uid === uid).customClaims = claims; },
  async updateUser() {},
};
const realLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'firebase-admin/app') return { initializeApp: () => ({}), cert: () => ({}), getApps: () => [{}] };
  if (request === 'firebase-admin/auth') return { getAuth: () => fakeAuth };
  return realLoad.call(this, request, ...rest);
};
const { createFirebaseUsers } = require('../src/users');
Module._load = realLoad;

test('staff directory is scanned once, filtered by role, and refreshed after a change', async () => {
  const users = createFirebaseUsers({});
  const managers = await users.listStaff('clinic_manager');
  assert.deepEqual(managers.map((m) => m.uid), ['m1']);
  const doctors = await users.listStaff('doctor');
  assert.deepEqual(doctors.map((m) => m.uid), ['d1']);
  assert.equal(scans, 1, 'second call must use the cache');
  assert.equal('role' in managers[0], false);

  await users.createManager({ email: 'new@x.test', name: 'Zed', branchId: 'br-riyadh', region: 'sa' });
  const after = await users.listStaff('clinic_manager');
  assert.equal(scans, 2, 'creating an account clears the cache');
  assert.deepEqual(after.map((m) => m.uid).sort(), ['m1', 'n3']);
});
