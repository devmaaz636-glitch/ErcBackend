/**
 * Patient portal domain store.
 *
 * Working data is held in memory for fast, synchronous reads and written
 * through to Redis after every change, so appointments and document metadata
 * survive server restarts. The HTTP contract is independent of this storage so
 * it can later move to Firestore/Postgres without touching the app.
 *
 * The catalog (treatments, doctors, clinics, regions, banners) is seed data
 * today; it is exposed through `catalog()` so an admin editor can replace it
 * later without changing any patient screen.
 */

const CLINICS = require('./patientClinicsSeed.json');
const { createRedisStorage } = require('./storage/redisStorage');

const TREATMENTS = [
  {
    id: 'laser-hair-removal',
    category: 'laser',
    name: 'Laser Hair Removal',
    department: 'Laser Treatments',
    description: 'A tailored laser plan for smoother, clearer-looking skin.',
    durationMin: 30,
    price: 600,
    sessions: 6,
    featured: true,
  },
  {
    id: 'laser-rejuvenation',
    category: 'laser',
    name: 'Laser Skin Rejuvenation',
    department: 'Laser Treatments',
    description: 'Target tone, texture and pigmentation with specialist laser care.',
    durationMin: 45,
    price: 750,
    sessions: 4,
  },
  {
    id: 'hair-prp',
    category: 'hair',
    name: 'Hair PRP',
    department: 'Hair Transplant',
    description: 'Support healthier, fuller-looking hair with PRP treatment.',
    durationMin: 45,
    price: 800,
    sessions: 4,
  },
  {
    id: 'dermal-fillers',
    category: 'fillers',
    name: 'Dermal Fillers',
    department: 'Cosmetic Injectables',
    description: 'A clinician-led injectable plan tailored to your natural features.',
    durationMin: 40,
    price: 900,
    sessions: 1,
  },
  {
    id: 'facelift-consultation',
    category: 'facelift',
    name: 'Facelift Consultation',
    department: 'Plastic Surgery',
    description: 'Explore surgical and non-surgical rejuvenation options safely.',
    durationMin: 60,
    price: 500,
    sessions: 1,
  },
];

// `email` links a doctor's login to their record (a `doctorId` custom claim
// also works). It is never sent to patients.
const DOCTORS = [
  { email: 'ercdoctor@gmail.com', id: 'dr-ahmed-khan', branchId: 'br-dubai', name: 'Dr. Ahmed Khan', department: 'Laser Treatments', specialty: 'Laser Specialist', workingDays: [1, 2, 3, 4, 5, 6] },
  { id: 'dr-sarah-malik', branchId: 'br-dubai', name: 'Dr. Sarah Malik', department: 'Laser Treatments', specialty: 'Laser Specialist', workingDays: [1, 2, 4, 5, 6] },
  { id: 'dr-yusuf-alharbi', branchId: 'br-dubai', name: 'Dr. Yusuf Alharbi', department: 'Hair Transplant', specialty: 'Hair Specialist', workingDays: [2, 3, 4, 5, 6] },
  { id: 'dr-maya-quinn', branchId: 'br-dubai', name: 'Dr. Maya Quinn', department: 'Cosmetic Injectables', specialty: 'Injectables Specialist', workingDays: [1, 3, 4, 5, 6] },
  { id: 'dr-hana-farouk', branchId: 'br-dubai', name: 'Dr. Hana Farouk', department: 'Plastic Surgery', specialty: 'Plastic Surgeon', workingDays: [1, 2, 3, 5, 6] },
];

const SLOTS = ['09:00 AM', '10:00 AM', '11:00 AM', '12:00 PM', '02:00 PM', '03:00 PM', '04:00 PM'];

const CATEGORIES = [
  { id: 'laser', label: 'Laser\nTreatments', section: 'Laser Treatments' },
  { id: 'hair', label: 'Hair Prp', section: 'Hair PRP' },
  { id: 'fillers', label: 'Dermal\nFillers', section: 'Dermal Fillers' },
  { id: 'facelift', label: 'Facelift', section: 'Facelift' },
];

// `treatmentId` makes the banner's call to action open that treatment.
const BANNERS = [
  {
    id: 'promo-1',
    eyebrow: 'Exclusive Beauty Deals',
    title: 'Save Up To 40%',
    body: 'Discover exclusive offers and experience the beauty you deserve.',
    cta: 'Book Now',
    imageKey: 'patientcard',
    treatmentId: 'laser-hair-removal',
  },
  {
    id: 'promo-2',
    eyebrow: 'New Season Offers',
    title: 'Glow With Confidence',
    body: 'Book premium skincare treatments with specialists at your clinic.',
    cta: 'Book Now',
    imageKey: 'patientcard',
    treatmentId: 'laser-rejuvenation',
  },
  {
    id: 'promo-3',
    eyebrow: 'Member Privileges',
    title: 'Priority Booking',
    body: 'Reserve preferred slots faster and manage follow-ups in one place.',
    cta: 'Book Now',
    imageKey: 'patientcard',
    treatmentId: null,
  },
];

// Regional pricing: price shown = base price x factor, in the region currency.
const REGIONS = [
  { key: 'UAE', currency: 'AED', factor: 1, flag: '🇦🇪' },
  { key: 'KSA', currency: 'SAR', factor: 1.05, flag: '🇸🇦' },
  { key: 'Oman', currency: 'OMR', factor: 0.1, flag: '🇴🇲' },
  { key: 'Pakistan', currency: 'PKR', factor: 75, flag: '🇵🇰' },
  { key: 'USA', currency: 'USD', factor: 0.27, flag: '🇺🇸' },
];

// Booking-screen branch ids that mean the same clinic as a manager branch id.
const BRANCH_ALIASES = { 'br-viera': 'br-nyc', 'br-islamabad': 'br-lahore' };
const branchKey = (value) => BRANCH_ALIASES[value] || value || '';
const SEED_BRANCH_IDS = new Set(CLINICS.map((clinic) => branchKey(clinic.branchId)));
const SEED_DOCTOR_IDS = new Set(DOCTORS.map((doctor) => doctor.id));
const SEED_TREATMENT_IDS = new Set(TREATMENTS.map((item) => item.id));

// Departments the patient app has dedicated category chips for.
const CATEGORY_IDS = {
  'Laser Treatments': 'laser',
  'Hair Transplant': 'hair',
  'Cosmetic Injectables': 'fillers',
  'Plastic Surgery': 'facelift',
};
const categoryIdFor = (department) =>
  CATEGORY_IDS[department] || String(department || 'other').toLowerCase().replace(/[^a-z0-9]+/g, '-');

// No 0/O or 1/I/L, so a code is hard to misread.
const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const ACTIVE_STATUSES = ['pending', 'upcoming'];
const WEEKDAY_KEYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

function isoDate(value) {
  const next = String(value || '').trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(next) ? next : '';
}

// Each branch keeps its own clock. A branch can name an IANA zone itself; if not,
// the clinic's city decides, then its region.
const REGION_ZONES = {
  UAE: 'Asia/Dubai', KSA: 'Asia/Riyadh', Oman: 'Asia/Muscat', Pakistan: 'Asia/Karachi', USA: 'America/New_York',
};
const BRANCH_ZONES = { 'br-tomball': 'America/Chicago' };

function validZone(zone) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return typeof zone === 'string' && zone.includes('/');
  } catch {
    return false;
  }
}

// How far the zone's clock is ahead of UTC at this instant, in milliseconds.
function zoneOffsetMs(zone, ms) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(ms));
  const get = (type) => Number(parts.find((part) => part.type === type).value);
  return Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second')) - Math.floor(ms / 1000) * 1000;
}

// Today's date (YYYY-MM-DD) on the clock of a zone; without a zone, the server's.
function todayKey(zone) {
  const now = new Date();
  if (zone && validZone(zone)) {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
    const get = (type) => parts.find((part) => part.type === type).value;
    return `${get('year')}-${get('month')}-${get('day')}`;
  }
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

function isPastDate(value, zone) {
  const date = isoDate(value);
  return Boolean(date && date < todayKey(zone));
}

function toDateLabel(value) {
  const [year, month, day] = String(value).split('-').map(Number);
  return new Date(year, month - 1, day).toLocaleDateString('en-US', {
    month: 'short', day: '2-digit', year: 'numeric',
  });
}

function endTime(start, durationMin) {
  const match = String(start).match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/i);
  if (!match) return '';
  let hours = Number(match[1]) % 12;
  if (match[3].toUpperCase() === 'PM') hours += 12;
  const total = hours * 60 + Number(match[2]) + Number(durationMin || 30);
  const nextHours = Math.floor(total / 60) % 24;
  const suffix = nextHours >= 12 ? 'PM' : 'AM';
  const displayHours = nextHours % 12 || 12;
  return `${displayHours}:${String(total % 60).padStart(2, '0')} ${suffix}`;
}

// Start of a "09:00 AM" slot on an ISO date, as a Date.
function slotStart(date, time, zone) {
  const match = String(time).match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/i);
  if (!match || !isoDate(date)) return null;
  let hours = Number(match[1]) % 12;
  if (match[3].toUpperCase() === 'PM') hours += 12;
  const [year, month, day] = date.split('-').map(Number);
  if (zone && validZone(zone)) {
    // The instant at which that wall-clock time happens in the branch's zone.
    const wall = Date.UTC(year, month - 1, day, hours, Number(match[2]));
    const first = wall - zoneOffsetMs(zone, wall);
    return new Date(wall - zoneOffsetMs(zone, first));
  }
  return new Date(year, month - 1, day, hours, Number(match[2]));
}

// Policy shown to patients: no cancelling / rescheduling inside 5 hours of the visit.
const CHANGE_WINDOW_HOURS = 5;

function bookingError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function createPatientPortalStore({ redis, storage = createRedisStorage(redis) } = {}) {
  const appointmentsByPatient = new Map();
  const documentsByPatient = new Map();
  const medicalByPatient = new Map();
  const doctorUids = new Map();
  let scheduleRequests = [];
  // Seeded on first run, then owned by the clinic managers and saved.
  let doctors = DOCTORS.map((item) => ({ ...item, status: 'active' }));
  let customTreatments = [];
  let treatmentOverrides = {}; // { branchId: { treatmentId: patch } }
  let removedTreatments = {}; // { branchId: [treatmentId] }
  // Seeded from the real clinic list, then owned by the admin.
  let branches = CLINICS.map((clinic) => ({
    ...clinic,
    id: branchKey(clinic.branchId),
    clinicId: clinic.id,
    status: 'active',
  }));
  let baseTreatments = TREATMENTS.map((item) => ({ ...item, status: 'active' }));
  let quotas = []; // { id, branchId, treatmentId, target }
  const managerUids = new Map(); // uid -> branchId

  function markSeeds() {
    doctors = doctors.map((item) => (SEED_DOCTOR_IDS.has(item.id) ? { ...item, seeded: true } : item));
    branches = branches.map((item) => (SEED_BRANCH_IDS.has(item.id) ? { ...item, seeded: true } : item));
    baseTreatments = baseTreatments.map((item) => (SEED_TREATMENT_IDS.has(item.id) ? { ...item, seeded: true } : item));
  }
  markSeeds();

  function appointments(uid) {
    if (!appointmentsByPatient.has(uid)) appointmentsByPatient.set(uid, []);
    return appointmentsByPatient.get(uid);
  }

  function documents(uid) {
    if (!documentsByPatient.has(uid)) documentsByPatient.set(uid, []);
    return documentsByPatient.get(uid);
  }

  // ── Persistence (write-through) ────────────────────────────────────────────
  let writeChain = Promise.resolve();

  const snapshot = () =>
    JSON.parse(
      JSON.stringify({
        appointments: Object.fromEntries(appointmentsByPatient),
        documents: Object.fromEntries(documentsByPatient),
        medical: Object.fromEntries(medicalByPatient),
        doctorUids: Object.fromEntries(doctorUids),
        scheduleRequests,
        doctors,
        customTreatments,
        treatmentOverrides,
        removedTreatments,
        branches,
        baseTreatments,
        quotas,
        managerUids: Object.fromEntries(managerUids),
      })
    );

  function apply(data) {
    const fill = (map, source) => {
      map.clear();
      for (const [key, value] of Object.entries(source || {})) map.set(key, value);
    };
    fill(appointmentsByPatient, data.appointments);
    fill(documentsByPatient, data.documents);
    fill(medicalByPatient, data.medical);
    fill(doctorUids, data.doctorUids);
    fill(managerUids, data.managerUids);
    scheduleRequests = Array.isArray(data.scheduleRequests) ? data.scheduleRequests : [];
    if (Array.isArray(data.doctors) && data.doctors.length) doctors = data.doctors;
    customTreatments = data.customTreatments || [];
    treatmentOverrides = data.treatmentOverrides || {};
    removedTreatments = data.removedTreatments || {};
    if (Array.isArray(data.branches) && data.branches.length) branches = data.branches;
    if (Array.isArray(data.baseTreatments) && data.baseTreatments.length) baseTreatments = data.baseTreatments;
    quotas = Array.isArray(data.quotas) ? data.quotas : [];
    markSeeds();
  }

  /**
   * Save the current state. A failure is never swallowed: memory is reloaded to
   * match what is really stored, and `flush()` rejects so the caller is told.
   */
  function persist() {
    const state = snapshot();
    writeChain = writeChain
      .catch(() => {})
      .then(() => storage.save(state))
      .catch(async (error) => {
        console.error(`[storage] could not save: ${error.message}`);
        const stored = await storage.load().catch(() => null);
        if (stored) apply(stored);
        if (error.code === '23505') {
          throw bookingError('SLOT_UNAVAILABLE', 'This time was just taken. Please choose another slot.');
        }
        throw bookingError('SAVE_FAILED', 'Your change could not be saved. Please try again.');
      });
    writeChain.catch(() => {});
    return writeChain;
  }

  // A failed load must stop the server: starting empty would overwrite real data.
  const ready = (async () => {
    const data = await storage.load();
    if (data) apply(data);
  })();
  ready.catch((error) => console.error(`[storage] could not load saved data: ${error.message}`));

  // ── Branch catalog ───
  function treatmentsFor(branchId) {
    const key = branchKey(branchId);
    const overrides = treatmentOverrides[key] || {};
    const removed = new Set(removedTreatments[key] || []);
    const shared = baseTreatments
      .filter((item) => item.status !== 'retired')
      .map((item) => ({ ...item, ...(overrides[item.id] || {}) }));
    const custom = customTreatments.filter((item) => !key || item.branchId === key);
    return [...custom, ...shared]
      .filter((item) => !removed.has(item.id))
      .map((item) => ({ ...item, category: categoryIdFor(item.department) }));
  }

  const anyTreatment = (id) =>
    customTreatments.find((item) => item.id === id) || baseTreatments.find((item) => item.id === id) || null;

  const branchById = (id) => branches.find((item) => item.id === branchKey(id)) || null;

  /** The clock a branch runs on. */
  const zoneOfBranch = (id) => {
    const branch = branchById(id);
    if (!branch) return undefined;
    if (validZone(branch.timeZone)) return branch.timeZone;
    return BRANCH_ZONES[branch.id] || REGION_ZONES[branch.region] || undefined;
  };

  const activeDoctors = (branchId) =>
    doctors.filter(
      (item) => item.status !== 'inactive' && (!branchId || item.branchId === branchKey(branchId))
    );

  const bookableDoctors = (branchId) =>
    activeDoctors(branchId).filter((item) => branchById(item.branchId)?.status !== 'inactive');

  const doctorById = (id) => doctors.find((item) => item.id === id) || null;

  const canPerform = (doctor, treatment) =>
    treatment.doctorIds?.length
      ? treatment.doctorIds.includes(doctor.id)
      : doctor.department === treatment.department;

  const appointmentBranch = (item) => doctorById(item.doctorId)?.branchId || branchKey(item.branchId);
  const zoneOfDoctor = (doctorId) => zoneOfBranch(doctorById(doctorId)?.branchId);
  const zoneOfAppointment = (item) => zoneOfBranch(appointmentBranch(item));

  function categoriesFor(list) {
    const known = new Map(CATEGORIES.map((item) => [item.id, item]));
    return [...new Set(list.map((item) => item.category))].map(
      (id) =>
        known.get(id) || {
          id,
          label: list.find((item) => item.category === id).department,
          section: list.find((item) => item.category === id).department,
        }
    );
  }

  // ── Rules ──────────────────────────────────────────────────────────────────
  function availableSlots(doctorId, date) {
    const doctor = doctorById(doctorId);
    const zone = doctor ? zoneOfBranch(doctor.branchId) : undefined;
    if (!doctor || doctor.status === 'inactive' || !isoDate(date) || isPastDate(date, zone)) return [];
    if (branchById(doctor.branchId)?.status === 'inactive') return [];
    const weekday = new Date(`${date}T00:00:00`).getDay();
    if (onLeave(doctorId, date)) return [];
    const hours = approvedHours(doctorId);
    const day = hours ? hours[WEEKDAY_KEYS[weekday]] : null;
    if (hours ? !day?.enabled : !doctor.workingDays.includes(weekday)) return [];
    const from = day ? slotStart(date, day.start, zone) : null;
    const until = day ? slotStart(date, day.end, zone) : null;
    const reserved = [...appointmentsByPatient.values()]
      .flat()
      .filter((item) => item.doctorId === doctorId && item.date === date && item.status !== 'canceled')
      .map((item) => item.time);
    const now = Date.now();
    return SLOTS.filter((slot) => {
      if (reserved.includes(slot)) return false;
      // Today: hide times that have already started.
      const start = slotStart(date, slot, zone);
      if (start && from && start < from) return false;
      if (start && until && start >= until) return false;
      return !start || start.getTime() > now;
    });
  }

  function assertChangeAllowed(item, verb) {
    const start = slotStart(item.date, item.time, zoneOfAppointment(item));
    if (start && start.getTime() - Date.now() < CHANGE_WINDOW_HOURS * 3600 * 1000) {
      throw bookingError(
        'INVALID_STATUS',
        `This appointment is within ${CHANGE_WINDOW_HOURS} hours, so it can no longer be ${verb} in the app. Please call the clinic.`
      );
    }
  }

  /** Short code staff read out and patients quote. Random, and never repeats one in use. */
  function newRequestCode() {
    const used = new Set([...appointmentsByPatient.values()].flat().map((item) => item.requestId));
    for (;;) {
      const code = 'APT-' + [...require('node:crypto').randomBytes(6)].map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');
      if (!used.has(code)) return code;
    }
  }

  function patientHasSlot(uid, date, time, ignoreId) {
    return appointments(uid).some(
      (item) =>
        item.id !== ignoreId &&
        item.date === date &&
        item.time === time &&
        ACTIVE_STATUSES.includes(item.status)
    );
  }

  // ── Doctors, schedule and leave ────────────────────────────────────────────
  function approvedHours(doctorId) {
    const own = doctorById(doctorId)?.weeklySchedule;
    if (own) return own;
    const approved = scheduleRequests
      .filter((r) => r.doctorId === doctorId && r.mode !== 'leave' && r.status === 'approved' && r.weeklySchedule)
      .sort((a, b) => String(b.decidedAt || '').localeCompare(String(a.decidedAt || '')));
    return approved[0]?.weeklySchedule || null;
  }

  function onLeave(doctorId, date) {
    return scheduleRequests.some(
      (r) =>
        r.doctorId === doctorId &&
        r.mode === 'leave' &&
        r.status === 'approved' &&
        r.leaveFrom &&
        date >= r.leaveFrom &&
        date <= (r.leaveTo || r.leaveFrom)
    );
  }

  function publicDoctor(doctor) {
    // Login email and private contact details never go to patients.
    const { email, contact, weeklySchedule, loginDisabled, seeded, ...rest } = doctor;
    const hours = approvedHours(doctor.id);
    return {
      ...rest,
      workingDays: hours
        ? WEEKDAY_KEYS.map((key, index) => (hours[key]?.enabled ? index : null)).filter((v) => v !== null)
        : doctor.workingDays,
    };
  }

  function defaultWeekly(doctor) {
    return Object.fromEntries(
      WEEKDAY_KEYS.map((key, index) => [
        key,
        { enabled: doctor.workingDays.includes(index), start: '09:00 AM', end: '05:00 PM' },
      ])
    );
  }

  // ── Appointments as the doctor sees them ───────────────────────────────────
  function doctorAppointments(doctorId) {
    return [...appointmentsByPatient.values()]
      .flat()
      .filter((item) => item.doctorId === doctorId)
      .sort((a, b) => sortKey(a).localeCompare(sortKey(b)))
      .map((item) => withDocument(item.patientUid, item));
  }

  function sortKey(item) {
    const start = slotStart(item.date, item.time, zoneOfAppointment(item));
    return start ? String(start.getTime()).padStart(15, '0') : `${item.date}`;
  }

  function findForDoctor(doctorId, id) {
    for (const list of appointmentsByPatient.values()) {
      const item = list.find((entry) => entry.id === id && entry.doctorId === doctorId);
      if (item) return item;
    }
    return null;
  }

  function doctorHasPatient(doctorId, patientUid) {
    return appointments(patientUid).some((item) => item.doctorId === doctorId);
  }

  /** Editing a medical record needs a confirmed or completed visit, not just a booking request. */
  function doctorMayEditMedical(doctorId, patientUid) {
    return appointments(patientUid).some(
      (item) => item.doctorId === doctorId && (item.status === 'upcoming' || item.status === 'completed')
    );
  }

  function medical(uid) {
    const record = medicalByPatient.get(uid);
    return {
      allergies: record?.allergies || [],
      medications: record?.medications || [],
      updatedAt: record?.updatedAt || null,
      updatedBy: record?.updatedBy || null,
    };
  }

  function popularTreatments(branchId) {
    const counts = new Map();
    for (const list of appointmentsByPatient.values()) {
      for (const apt of list) {
        if (!apt?.treatmentId || apt.status === 'canceled') continue;
        counts.set(apt.treatmentId, (counts.get(apt.treatmentId) || 0) + 1);
      }
    }
    const ranked = treatmentsFor(branchId)
      .map((item) => ({ ...item, bookingCount: counts.get(item.id) || 0 }))
      .sort((a, b) => {
        if (b.bookingCount !== a.bookingCount) return b.bookingCount - a.bookingCount;
        return String(a.name).localeCompare(String(b.name));
      });
    // Prefer treatments patients actually book; if none yet, keep catalog order.
    const booked = ranked.filter((item) => item.bookingCount > 0);
    return booked.length ? booked : ranked;
  }

  function withDocument(uid, item) {
    const doc = documents(uid).find((entry) => entry.appointmentId === item.id);
    return {
      ...item,
      document: doc ? { id: doc.id, name: doc.name, mimeType: doc.mimeType, size: doc.size || 0 } : null,
    };
  }

  /**
   * Treatment plans that still need attention for this patient:
   *  - "due": sessions are left but nothing is booked
   *  - "upcoming": the next session is already booked
   */
  function followUps(uid) {
    const byTreatment = new Map();
    for (const apt of appointments(uid)) {
      if (!apt.treatmentId) continue;
      if (!byTreatment.has(apt.treatmentId)) byTreatment.set(apt.treatmentId, []);
      byTreatment.get(apt.treatmentId).push(apt);
    }
    const items = [];
    for (const [treatmentId, list] of byTreatment) {
      const treatment = anyTreatment(treatmentId);
      const total = Number(treatment?.sessions || Math.max(...list.map((a) => Number(a.sessions) || 1)));
      const completed = list.filter((a) => a.status === 'completed');
      const next = list
        .filter((a) => ACTIVE_STATUSES.includes(a.status) && a.date >= todayKey(zoneOfAppointment(a)))
        .sort((a, b) => `${a.date}${a.time}`.localeCompare(`${b.date}${b.time}`))[0] || null;
      const last = completed.slice().sort((a, b) => b.date.localeCompare(a.date))[0] || null;
      let status = null;
      if (next) status = 'upcoming';
      else if (completed.length > 0 && completed.length < total) status = 'due';
      if (!status) continue;
      const anchor = next || last || list[0];
      items.push({
        treatmentId,
        treatment: anchor.treatment,
        department: anchor.department,
        doctorId: anchor.doctorId,
        doctorName: anchor.doctorName,
        basePrice: anchor.basePrice,
        sessions: total,
        completed: completed.length,
        status,
        next: next ? withDocument(uid, next) : null,
        lastVisit: last ? last.date : null,
      });
    }
    const rank = { due: 0, upcoming: 1 };
    return items.sort((a, b) => {
      if (rank[a.status] !== rank[b.status]) return rank[a.status] - rank[b.status];
      return String(a.next?.date || '').localeCompare(String(b.next?.date || ''));
    });
  }

  return {
    ready,
    flush: () => writeChain,

    // ── Doctor identity ──
    findDoctor({ doctorId, email } = {}) {
      const mail = String(email || '').trim().toLowerCase();
      return (
        activeDoctors().find((item) => doctorId && item.id === doctorId) ||
        activeDoctors().find((item) => mail && item.email === mail) ||
        null
      );
    },
    rememberDoctorUid(doctorId, uid) {
      if (!uid || doctorUids.get(doctorId) === uid) return;
      doctorUids.set(doctorId, uid);
      persist();
    },
    getDoctorUid: (doctorId) => doctorUids.get(doctorId) || null,

    // ── Doctor views ──
    doctorAppointments,
    doctorAppointment(doctorId, id) {
      const item = findForDoctor(doctorId, id);
      if (!item) return null;
      const history = doctorAppointments(doctorId).filter(
        (entry) => entry.patientUid === item.patientUid && entry.id !== item.id
      );
      return {
        appointment: withDocument(item.patientUid, item),
        history: history.reverse(),
        medical: medical(item.patientUid),
      };
    },
    doctorDashboard(doctorId) {
      const zone = zoneOfDoctor(doctorId);
      const today = todayKey(zone);
      const all = doctorAppointments(doctorId);
      const todays = all.filter((a) => a.date === today && a.status !== 'canceled');
      const upcoming = all.filter((a) => a.status === 'upcoming' && a.date >= today);
      const pending = all.filter((a) => a.status === 'pending' && a.date >= today);
      const next =
        upcoming.find((a) => {
          const start = slotStart(a.date, a.time, zone);
          return start && start.getTime() >= Date.now();
        }) || null;
      const followUpList = [];
      for (const uid of new Set(all.map((a) => a.patientUid))) {
        for (const plan of followUps(uid)) {
          if (plan.doctorId === doctorId && plan.status === 'due') {
            const latest = all.filter((a) => a.patientUid === uid && a.treatmentId === plan.treatmentId).pop();
            followUpList.push({ ...plan, patientUid: uid, patientName: latest.patientName, appointmentId: latest.id });
          }
        }
      }
      return {
        stats: {
          today: todays.length,
          upcoming: upcoming.length,
          pending: pending.length,
          canceledToday: all.filter((a) => a.date === today && a.status === 'canceled').length,
        },
        next,
        today: todays,
        pending,
        followUps: followUpList,
      };
    },
    doctorPatients(doctorId) {
      const today = todayKey(zoneOfDoctor(doctorId));
      const grouped = new Map();
      for (const item of doctorAppointments(doctorId)) {
        if (!grouped.has(item.patientUid)) grouped.set(item.patientUid, []);
        grouped.get(item.patientUid).push(item);
      }
      return [...grouped.entries()].map(([uid, list]) => {
        const next = list.find((a) => ACTIVE_STATUSES.includes(a.status) && a.date >= today) || null;
        const latest = next || list[list.length - 1];
        return {
          uid,
          name: latest.patientName,
          appointmentId: latest.id,
          treatment: latest.treatment,
          status: latest.status,
          date: latest.date,
          dateLabel: latest.dateLabel,
          time: latest.time,
          visits: list.filter((a) => a.status === 'completed').length,
          total: list.length,
        };
      });
    },
    doctorUpdateAppointment(doctorId, id, input = {}) {
      const item = findForDoctor(doctorId, id);
      if (!item) return null;
      const action = String(input.action || '').toLowerCase();
      const today = todayKey(zoneOfDoctor(doctorId));
      if (action === 'confirm') {
        if (item.status !== 'pending') throw bookingError('INVALID_STATUS', 'Only a pending request can be confirmed.');
        if (item.date < today) throw bookingError('INVALID_STATUS', 'This date has passed. Reschedule it first.');
        item.status = 'upcoming';
        item.confirmedAt = new Date().toISOString();
      } else if (action === 'complete') {
        if (item.status !== 'upcoming') throw bookingError('INVALID_STATUS', 'Confirm the appointment before completing it.');
        if (item.date > today) throw bookingError('INVALID_STATUS', 'A future appointment cannot be marked completed.');
        item.status = 'completed';
        item.completedAt = new Date().toISOString();
        item.visitNotes = String(input.notes || '').trim().slice(0, 2000);
      } else if (action === 'cancel') {
        if (!ACTIVE_STATUSES.includes(item.status)) throw bookingError('INVALID_STATUS', 'This appointment cannot be cancelled.');
        const reason = String(input.reason || '').trim();
        if (!reason) throw bookingError('INVALID_ACTION', 'Give the patient a reason for cancelling.');
        item.status = 'canceled';
        item.canceledBy = 'doctor';
        item.cancelReason = reason.slice(0, 500);
      } else if (action === 'reschedule') {
        if (!ACTIVE_STATUSES.includes(item.status)) throw bookingError('INVALID_STATUS', 'This appointment cannot be rescheduled.');
        const date = isoDate(input.date);
        const time = String(input.time || '').trim();
        if (!date || !time || !availableSlots(doctorId, date).includes(time)) {
          throw bookingError('SLOT_UNAVAILABLE', 'Choose an available date and time.');
        }
        if (patientHasSlot(item.patientUid, date, time, item.id)) {
          throw bookingError('SLOT_UNAVAILABLE', 'The patient already has an appointment at this time.');
        }
        item.date = date;
        item.dateLabel = toDateLabel(date);
        item.time = time;
        item.endTime = endTime(time, item.durationMinutes);
        item.status = 'upcoming';
        item.rescheduledBy = 'doctor';
        item.rescheduleReason = String(input.reason || '').trim().slice(0, 500);
      } else {
        throw bookingError('INVALID_ACTION', 'Unsupported appointment action.');
      }
      item.updatedAt = new Date().toISOString();
      persist();
      return withDocument(item.patientUid, item);
    },

    // ── Medical record (patient writes own; their doctor may edit) ──
    getMedical: medical,
    doctorHasPatient,
    doctorMayEditMedical,
    saveMedical(uid, input = {}, updatedBy = 'patient') {
      const text = (value, max) => String(value || '').trim().slice(0, max);
      const allergies = (Array.isArray(input.allergies) ? input.allergies : [])
        .map((entry) => text(entry, 80))
        .filter(Boolean)
        .slice(0, 30);
      const medications = (Array.isArray(input.medications) ? input.medications : [])
        .map((entry) => ({ name: text(entry?.name, 80), frequency: text(entry?.frequency, 40) }))
        .filter((entry) => entry.name)
        .slice(0, 30);
      medicalByPatient.set(uid, { allergies, medications, updatedAt: new Date().toISOString(), updatedBy });
      persist();
      return medical(uid);
    },

    // ── Schedule and leave ──
    saveScheduleRequest(request) {
      const index = scheduleRequests.findIndex((r) => r.id === request.id);
      if (index >= 0) scheduleRequests[index] = { ...scheduleRequests[index], ...request };
      else scheduleRequests.unshift({ ...request });
      if (request.mode !== 'leave' && request.status === 'approved' && request.weeklySchedule) {
        const doctor = doctorById(request.doctorId);
        if (doctor) doctor.weeklySchedule = request.weeklySchedule;
      }
      persist();
    },
    allScheduleRequests: () => scheduleRequests.slice(),
    doctorSchedule(doctorId) {
      const doctor = doctorById(doctorId);
      const mine = scheduleRequests.filter((r) => r.doctorId === doctorId);
      return {
        weeklySchedule: approvedHours(doctorId) || defaultWeekly(doctor),
        leaves: mine.filter((r) => r.mode === 'leave'),
        latestHoursRequest: mine.find((r) => r.mode !== 'leave') || null,
      };
    },
    catalog({ branchId } = {}) {
      const treatments = treatmentsFor(branchId).map(({ seeded, ...item }) => item);
      return {
        treatments,
        doctors: bookableDoctors(branchId).map(publicDoctor),
        categories: categoriesFor(treatments),
        banners: BANNERS,
        // The booking screens match on the clinic's own ids.
        clinics: branches.filter((b) => b.status !== 'inactive').map(({ seeded, ...b }) => ({ ...b, id: b.clinicId || b.id, branchId: b.branchId || b.id })),
        regions: REGIONS,
        popular: popularTreatments(branchId).map(({ seeded, ...item }) => item),
      };
    },

    // ── Branches, base treatments and quotas (admin) ──
    branches: () => branches.slice(),
    branch: branchById,
    branchZone: zoneOfBranch,
    isValidZone: validZone,
    saveBranch(input, id) {
      let branch = id ? branchById(id) : null;
      if (id && !branch) return null;
      const clash = branches.some(
        (item) => item !== branch && item.name.toLowerCase() === input.name.toLowerCase()
      );
      if (clash) throw bookingError('NAME_IN_USE', 'Another branch already has this name.');
      if (!branch) {
        const newId = `br-${input.city.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${Math.random().toString(36).slice(2, 6)}`;
        branch = { id: newId, clinicId: newId, branchId: newId, status: 'active', aliases: [], tagline: '' };
        branches.push(branch);
      }
      Object.assign(branch, input);
      persist();
      return branch;
    },
    openAppointments(branchId) {
      const today = todayKey(zoneOfBranch(branchId));
      return this.branchAppointments(branchId).filter((a) => ACTIVE_STATUSES.includes(a.status) && a.date >= today);
    },
    setBranchStatus(id, status) {
      const branch = branchById(id);
      if (!branch) return null;
      if (status === 'inactive') {
        const open = this.openAppointments(branch.id);
        if (open.length) {
          throw bookingError(
            'BRANCH_HAS_APPOINTMENTS',
            `${branch.name} still has ${open.length} open appointment(s). They must be completed, moved or cancelled first.`
          );
        }
      }
      branch.status = status === 'inactive' ? 'inactive' : 'active';
      persist();
      return branch;
    },
    allAppointments() {
      return [...appointmentsByPatient.values()]
        .flat()
        .map((item) => ({ ...item, branchId: appointmentBranch(item) }))
        .sort((a, b) => sortKey(a).localeCompare(sortKey(b)));
    },
    allDoctors: () => activeDoctors(),
    baseTreatments: () => baseTreatments.slice(),
    saveBaseTreatment(input, id) {
      let item = id ? baseTreatments.find((entry) => entry.id === id) : null;
      if (id && !item) return null;
      const clash = baseTreatments.some(
        (entry) => entry !== item && entry.status !== 'retired' && entry.name.toLowerCase() === input.name.toLowerCase()
      );
      if (clash) throw bookingError('NAME_IN_USE', 'Another treatment already has this name.');
      if (!item) {
        item = { id: `tx-base-${Date.now().toString(36)}`, status: 'active', createdAt: new Date().toISOString() };
        baseTreatments.push(item);
      }
      // Existing bookings keep the price they were made at.
      Object.assign(item, input, { category: categoryIdFor(input.department) });
      persist();
      return item;
    },
    retireBaseTreatment(id) {
      const item = baseTreatments.find((entry) => entry.id === id);
      if (!item) return null;
      item.status = 'retired';
      persist();
      return item;
    },
    quotas: () => quotas.slice(),
    setQuota(branchId, treatmentId, target) {
      const id = `${branchKey(branchId)}|${treatmentId}`;
      quotas = quotas.filter((item) => item.id !== id);
      if (target > 0) quotas.push({ id, branchId: branchKey(branchId), treatmentId, target });
      persist();
    },

    // ── Clinic manager ──
    branchKey,
    regions: REGIONS,
    rememberManager(uid, branchId) {
      if (!uid || managerUids.get(uid) === branchId) return;
      managerUids.set(uid, branchId);
      persist();
    },
    managerUidsFor: (branchId) =>
      [...managerUids.entries()].filter(([, branch]) => branch === branchKey(branchId)).map(([uid]) => uid),
    /** A doctor who has never signed in cannot confirm, so the manager may. */
    doctorHasLogin: (doctorId) => {
      const doctor = doctorById(doctorId);
      if (doctor?.loginDisabled) return false;
      return doctorUids.has(doctorId) || doctor?.email === 'ercdoctor@gmail.com';
    },
    /** Link or switch off a doctor's sign-in account. */
    setDoctorLogin(doctorId, { email, disabled }) {
      const doctor = doctorById(doctorId);
      if (!doctor) return null;
      if (email) doctor.email = email;
      if (disabled) {
        doctor.loginDisabled = true;
        doctorUids.delete(doctorId);
      } else {
        delete doctor.loginDisabled;
      }
      persist();
      return doctor;
    },
    /**
     * Forget a patient. Open bookings are cancelled; all appointments are kept
     * under a random id with nothing that identifies the person.
     */
    erasePatient(uid) {
      const alias = `deleted-${require('node:crypto').randomUUID()}`;
      const now = new Date().toISOString();
      const cancelled = [];
      const kept = (appointmentsByPatient.get(uid) || []).map((item) => {
        const { notes, visitNotes, cancelReason, rescheduleReason, ...rest } = item;
        const next = { ...rest, patientUid: alias, patientName: 'Deleted patient', updatedAt: now };
        if (ACTIVE_STATUSES.includes(next.status)) {
          if (next.date >= todayKey(zoneOfAppointment(item))) cancelled.push({ ...next });
          next.status = 'canceled';
          next.cancelReason = 'Patient account deleted';
        }
        return next;
      });
      const documentIds = (documentsByPatient.get(uid) || []).map((doc) => doc.id);
      appointmentsByPatient.delete(uid);
      if (kept.length) appointmentsByPatient.set(alias, kept);
      documentsByPatient.delete(uid);
      medicalByPatient.delete(uid);
      persist();
      return { cancelled, documentIds };
    },
    branchDoctors: (branchId) => activeDoctors(branchId),
    doctorRecord: doctorById,
    saveDoctor(branchId, input, id) {
      let doctor = id ? doctorById(id) : null;
      if (id && (!doctor || doctor.branchId !== branchKey(branchId))) return null;
      const email = String(input.contact?.email || '').trim().toLowerCase();
      if (email && doctors.some((item) => item.id !== id && item.status !== 'inactive' && item.email === email)) {
        throw bookingError('EMAIL_IN_USE', 'Another doctor already uses this email.');
      }
      if (!doctor) {
        doctor = { id: `dr-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, branchId: branchKey(branchId), status: 'active' };
        doctors.push(doctor);
      }
      const weekly = input.weeklySchedule || doctor.weeklySchedule || null;
      Object.assign(doctor, {
        name: input.name,
        specialty: input.specialty,
        department: input.department || doctor.department || input.specialty,
        photo: input.photo !== undefined ? input.photo : doctor.photo || null,
        contact: input.contact || doctor.contact || { phone: '', email: '' },
        // Keep an existing login link when the form leaves the email empty.
        email: email || doctor.email || '',
        status: input.status || doctor.status,
        weeklySchedule: weekly,
        workingDays: weekly
          ? WEEKDAY_KEYS.map((key, index) => (weekly[key]?.enabled ? index : null)).filter((v) => v !== null)
          : doctor.workingDays || [1, 2, 3, 4, 5, 6],
      });
      persist();
      return doctor;
    },
    deactivateDoctor(branchId, id) {
      const doctor = doctorById(id);
      if (!doctor || doctor.branchId !== branchKey(branchId)) return null;
      const today = todayKey(zoneOfBranch(doctor.branchId));
      const open = doctorAppointments(id).filter((a) => ACTIVE_STATUSES.includes(a.status) && a.date >= today);
      if (open.length) {
        throw bookingError(
          'DOCTOR_HAS_APPOINTMENTS',
          `${doctor.name} still has ${open.length} open appointment(s). Reschedule or cancel them first.`
        );
      }
      doctor.status = 'inactive';
      persist();
      return doctor;
    },
    branchTreatments: (branchId) => treatmentsFor(branchId),
    saveTreatment(branchId, input, id) {
      const key = branchKey(branchId);
      if (!id) {
        const created = { id: `tx-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, branchId: key, createdAt: new Date().toISOString(), ...input };
        customTreatments.unshift(created);
        persist();
        return created.id;
      }
      if (!treatmentsFor(key).some((item) => item.id === id)) return null;
      const custom = customTreatments.find((item) => item.id === id && item.branchId === key);
      if (custom) Object.assign(custom, input);
      else {
        treatmentOverrides[key] = treatmentOverrides[key] || {};
        treatmentOverrides[key][id] = { ...(treatmentOverrides[key][id] || {}), ...input };
      }
      persist();
      return id;
    },
    removeTreatment(branchId, id) {
      const key = branchKey(branchId);
      if (!treatmentsFor(key).some((item) => item.id === id)) return false;
      if (customTreatments.some((item) => item.id === id && item.branchId === key)) {
        customTreatments = customTreatments.filter((item) => item.id !== id);
      } else {
        removedTreatments[key] = [...(removedTreatments[key] || []), id];
      }
      persist();
      return true;
    },
    branchAppointments(branchId) {
      return [...appointmentsByPatient.values()]
        .flat()
        .filter((item) => appointmentBranch(item) === branchKey(branchId))
        .sort((a, b) => sortKey(a).localeCompare(sortKey(b)))
        .map((item) => withDocument(item.patientUid, item));
    },
    managerUpdateAppointment(branchId, id, input = {}) {
      const item = this.branchAppointments(branchId).find((entry) => entry.id === id);
      if (!item) return null;
      const action = String(input.action || '').toLowerCase();
      const record = appointments(item.patientUid).find((entry) => entry.id === id);
      if (action === 'approve') {
        if (this.doctorHasLogin(record.doctorId)) {
          throw bookingError('DOCTOR_CONFIRMS', `${record.doctorName} confirms their own bookings.`);
        }
        return this.doctorUpdateAppointment(record.doctorId, id, { action: 'confirm' });
      }
      if (action === 'reject') {
        return this.doctorUpdateAppointment(record.doctorId, id, {
          action: 'cancel',
          reason: String(input.reason || '').trim() || 'Declined by the clinic',
        });
      }
      if (action === 'reschedule') {
        const updated = this.doctorUpdateAppointment(record.doctorId, id, { ...input, action: 'reschedule' });
        // The doctor still has to confirm a time the manager chose.
        record.status = 'pending';
        record.rescheduledBy = 'manager';
        persist();
        return { ...updated, status: 'pending', rescheduledBy: 'manager' };
      }
      throw bookingError('INVALID_ACTION', 'Unsupported appointment action.');
    },
    availability(doctorId, date) {
      return { slots: availableSlots(doctorId, date) };
    },
    listAppointments(uid) {
      return appointments(uid)
        .slice()
        .sort((a, b) => `${b.date}${b.time}`.localeCompare(`${a.date}${a.time}`))
        .map((item) => withDocument(uid, item));
    },
    followUps,
    listDocuments(uid) {
      return documents(uid).slice();
    },
    getDocument(uid, id) {
      return documents(uid).find((entry) => entry.id === id) || null;
    },
    addDocument(uid, { appointmentId, name, mimeType, size }) {
      const appointment = appointments(uid).find((entry) => entry.id === appointmentId);
      if (!appointment) throw bookingError('NOT_FOUND', 'Appointment not found.');
      const list = documents(uid);
      // One attachment per appointment: a new upload replaces the old one.
      const replaced = list.filter((entry) => entry.appointmentId === appointmentId).map((entry) => entry.id);
      const kept = list.filter((entry) => entry.appointmentId !== appointmentId);
      const doc = {
        id: `doc-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        appointmentId,
        name: String(name || 'Document').slice(0, 160),
        mimeType: String(mimeType || ''),
        size: Number(size) || 0,
        uploadedAt: new Date().toISOString(),
      };
      documentsByPatient.set(uid, [doc, ...kept]);
      persist();
      return { doc, replaced };
    },
    createAppointment(uid, profile, input = {}) {
      const doctor = bookableDoctors().find((item) => item.id === input.doctorId);
      const treatment = doctor ? treatmentsFor(doctor.branchId).find((item) => item.id === input.treatmentId) : null;
      if (doctor && input.branchId && branchKey(input.branchId) !== doctor.branchId) {
        throw bookingError('INVALID_BOOKING', 'This doctor does not work at your selected clinic.');
      }
      const date = isoDate(input.date);
      const time = String(input.time || '').trim();
      if (!treatment || !doctor || !date || !time || !canPerform(doctor, treatment)) {
        throw bookingError('INVALID_BOOKING', 'Choose a treatment, eligible doctor, date and available time.');
      }
      if (isPastDate(date, zoneOfBranch(doctor.branchId))) {
        throw bookingError('INVALID_BOOKING', 'Please choose today or a future date.');
      }
      if (!availableSlots(doctor.id, date).includes(time)) {
        throw bookingError('SLOT_UNAVAILABLE', 'This time is no longer available. Please choose another slot.');
      }
      if (patientHasSlot(uid, date, time)) {
        throw bookingError('SLOT_UNAVAILABLE', 'You already have an appointment at this time.');
      }
      if (String(input.notes || '').length > 500) {
        throw bookingError('INVALID_BOOKING', 'Notes can be up to 500 characters.');
      }
      const now = new Date().toISOString();
      const item = {
        id: `apt-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        requestId: newRequestCode(),
        patientUid: uid,
        patientName: String(profile?.name || input.fullName || 'Patient').trim(),
        treatmentId: treatment.id,
        treatment: treatment.name,
        department: treatment.department,
        duration: `${treatment.durationMin} Min`,
        durationMinutes: treatment.durationMin,
        basePrice: treatment.price,
        sessions: treatment.sessions,
        doctorId: doctor.id,
        doctorName: doctor.name,
        doctorSpecialty: doctor.specialty,
        date,
        dateLabel: toDateLabel(date),
        time,
        endTime: endTime(time, treatment.durationMin),
        status: 'pending',
        notes: String(input.notes || '').trim(),
        branchId: doctor.branchId,
        createdAt: now,
        updatedAt: now,
      };
      appointments(uid).unshift(item);
      persist();
      return withDocument(uid, item);
    },
    updateAppointment(uid, id, input = {}) {
      const item = appointments(uid).find((entry) => entry.id === id);
      if (!item) return null;
      const action = String(input.action || '').toLowerCase();
      if (action === 'cancel') {
        if (['completed', 'canceled'].includes(item.status)) {
          throw bookingError('INVALID_STATUS', 'This appointment cannot be cancelled.');
        }
        assertChangeAllowed(item, 'cancelled');
        item.status = 'canceled';
        item.cancelReason = String(input.reason || '').trim();
      } else if (action === 'reschedule') {
        if (['completed', 'canceled'].includes(item.status)) {
          throw bookingError('INVALID_STATUS', 'This appointment cannot be rescheduled.');
        }
        assertChangeAllowed(item, 'rescheduled');
        const date = isoDate(input.date);
        const time = String(input.time || '').trim();
        if (isPastDate(date, zoneOfAppointment(item))) {
          throw bookingError('SLOT_UNAVAILABLE', 'Please choose today or a future date.');
        }
        if (!date || !time || !availableSlots(item.doctorId, date).includes(time)) {
          throw bookingError('SLOT_UNAVAILABLE', 'Choose an available date and time.');
        }
        if (patientHasSlot(uid, date, time, item.id)) {
          throw bookingError('SLOT_UNAVAILABLE', 'You already have an appointment at this time.');
        }
        item.date = date;
        item.dateLabel = toDateLabel(date);
        item.time = time;
        item.endTime = endTime(time, item.durationMinutes);
        item.status = 'pending';
        item.rescheduleReason = String(input.reason || '').trim();
      } else {
        throw bookingError('INVALID_ACTION', 'Unsupported appointment action.');
      }
      item.updatedAt = new Date().toISOString();
      persist();
      return withDocument(uid, item);
    },
  };
}

module.exports = { createPatientPortalStore, slotStart, todayKey, validZone };
