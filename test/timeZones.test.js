const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const Redis = require('ioredis-mock');
const { createPatientPortalStore, slotStart, todayKey, validZone } = require('../src/patientPortalStore');

describe('branch time zones', () => {
  it('turns a wall-clock slot into the right instant for each zone', () => {
    // Winter
    assert.equal(slotStart('2026-12-28', '09:00 AM', 'Asia/Dubai').toISOString(), '2026-12-28T05:00:00.000Z');
    assert.equal(slotStart('2026-12-28', '09:00 AM', 'Asia/Riyadh').toISOString(), '2026-12-28T06:00:00.000Z');
    assert.equal(slotStart('2026-12-28', '09:00 AM', 'Asia/Karachi').toISOString(), '2026-12-28T04:00:00.000Z');
    assert.equal(slotStart('2026-12-28', '09:00 AM', 'America/New_York').toISOString(), '2026-12-28T14:00:00.000Z');
    assert.equal(slotStart('2026-12-28', '09:00 AM', 'America/Chicago').toISOString(), '2026-12-28T15:00:00.000Z');
    // Summer time in New York, none in Dubai
    assert.equal(slotStart('2026-07-15', '09:00 AM', 'America/New_York').toISOString(), '2026-07-15T13:00:00.000Z');
    assert.equal(slotStart('2026-07-15', '09:00 AM', 'Asia/Dubai').toISOString(), '2026-07-15T05:00:00.000Z');
    // The day the clocks change in New York (8 Mar 2026): 09:00 is already summer time
    assert.equal(slotStart('2026-03-08', '09:00 AM', 'America/New_York').toISOString(), '2026-03-08T13:00:00.000Z');
    assert.equal(slotStart('2026-12-28', '12:00 AM', 'Asia/Dubai').toISOString(), '2026-12-27T20:00:00.000Z');
  });

  it('works out "today" on the branch clock, not the server clock', () => {
    const real = Date;
    // 2026-12-28 22:30 UTC: already the 29th in Dubai (+4), still the 28th in New York.
    const fixed = real.UTC(2026, 11, 28, 22, 30);
    global.Date = class extends real {
      constructor(...args) { super(...(args.length ? args : [fixed])); }
      static now() { return fixed; }
    };
    try {
      assert.equal(todayKey('Asia/Dubai'), '2026-12-29');
      assert.equal(todayKey('America/New_York'), '2026-12-28');
    } finally {
      global.Date = real;
    }
  });

  it('checks zone names', () => {
    assert.equal(validZone('Asia/Dubai'), true);
    assert.equal(validZone('Mars/Base'), false);
    assert.equal(validZone(''), false);
    assert.equal(validZone(undefined), false);
  });

  it('gives each seeded branch its own zone, and lets the admin override it', () => {
    const store = createPatientPortalStore({ redis: new Redis() });
    assert.equal(store.branchZone('br-dubai'), 'Asia/Dubai');
    assert.equal(store.branchZone('br-riyadh'), 'Asia/Riyadh');
    assert.equal(store.branchZone('br-muscat'), 'Asia/Muscat');
    assert.equal(store.branchZone('br-lahore'), 'Asia/Karachi');
    assert.equal(store.branchZone('br-branchburg'), 'America/New_York');
    assert.equal(store.branchZone('br-tomball'), 'America/Chicago');
    store.saveBranch({ name: 'Dubai Clinic', city: 'Dubai', region: 'UAE', address: 'x', timeZone: 'Asia/Muscat' }, 'br-dubai');
    assert.equal(store.branchZone('br-dubai'), 'Asia/Muscat');
  });
});

describe('slots and change window follow the branch clock', () => {
  const real = Date;
  const freeze = (ms) => {
    global.Date = class extends real {
      constructor(...args) { super(...(args.length ? args : [ms])); }
      static now() { return ms; }
    };
  };
  const everyDay = { sunday: 1, monday: 1, tuesday: 1, wednesday: 1, thursday: 1, friday: 1, saturday: 1 };
  const week = Object.fromEntries(Object.keys(everyDay).map((day) => [day, { enabled: true, start: '09:00 AM', end: '06:00 PM' }]));
  const doctorIn = (store, branchId, name) =>
    store.saveDoctor(branchId, { name, specialty: 'Laser Treatments', department: 'Laser Treatments', weeklySchedule: week }).id;

  it('hides a slot that has started in Dubai but not one in New York at the same moment', () => {
    // 2026-12-28 06:30 UTC = 10:30 in Dubai, 09:30 in Riyadh, 01:30 in New York.
    freeze(real.UTC(2026, 11, 28, 6, 30));
    try {
      const store = createPatientPortalStore({ redis: new Redis() });
      const dubai = doctorIn(store, 'br-dubai', 'Dr Dubai');
      const riyadh = doctorIn(store, 'br-riyadh', 'Dr Riyadh');
      const newYork = doctorIn(store, 'br-branchburg', 'Dr New York');
      const slots = (id) => store.availability(id, '2026-12-28').slots;
      assert.ok(!slots(dubai).includes('10:00 AM'), 'Dubai 10:00 has started');
      assert.ok(slots(dubai).includes('11:00 AM'));
      assert.ok(!slots(riyadh).includes('09:00 AM'), 'Riyadh 09:00 has started');
      assert.ok(slots(riyadh).includes('10:00 AM'));
      assert.ok(slots(newYork).includes('09:00 AM'), 'New York is still in the middle of the night');
    } finally {
      global.Date = real;
    }
  });

  it('counts the 5-hour change window on the branch clock', () => {
    // Appointment 2026-12-28 04:00 PM Dubai = 12:00 UTC. At 08:00 UTC it is 4 hours away.
    freeze(real.UTC(2026, 11, 28, 8, 0));
    try {
      const store = createPatientPortalStore({ redis: new Redis() });
      const dubai = doctorIn(store, 'br-dubai', 'Dr Dubai');
      const treatment = store.catalog('br-dubai').treatments[0];
      const booked = store.createAppointment('zt-patient', { name: 'Zed', email: 'z@test.com' }, {
        treatmentId: treatment.id, doctorId: dubai, date: '2026-12-28', time: '04:00 PM',
      });
      assert.throws(() => store.updateAppointment('zt-patient', booked.id, { action: 'cancel' }), /within 5 hours/);
    } finally {
      global.Date = real;
    }
  });
});
