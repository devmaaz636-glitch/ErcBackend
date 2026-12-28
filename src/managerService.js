/**
 * Clinic-manager views, built entirely from the shared patient/doctor store so
 * a manager sees exactly what patients book and doctors confirm. Response
 * shapes match what the manager screens already read.
 */

const DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const DAY_LABELS = { monday: 'Monday', tuesday: 'Tuesday', wednesday: 'Wednesday', thursday: 'Thursday', friday: 'Friday', saturday: 'Saturday', sunday: 'Sunday' };

const { DEPARTMENTS } = require('./departments');

// Today on a branch's own clock (see patientPortalStore).
const { todayKey } = require('./patientPortalStore');

const pad = (value) => String(value).padStart(2, '0');

function createManagerService({ store, contactFor }) {
  function branchInfo(branchId) {
    const branch = store.branch(branchId);
    if (!branch) return null;
    const { id, name, city, region, address, status } = branch;
    return { id, name, city, region, address, status };
  }

  const regionOf = (branchId) => {
    const region = branchInfo(branchId)?.region || 'UAE';
    return store.regions.find((item) => item.key === region) || store.regions[0];
  };

  const requestStatus = (item) => {
    if (item.status === 'pending') return item.rescheduledBy || item.rescheduleReason ? 'rescheduled' : 'pending';
    if (item.status === 'upcoming') return 'approved';
    if (item.status === 'canceled') return 'rejected';
    return item.status;
  };

  function appointmentView(branchId, item) {
    const branch = branchInfo(branchId);
    return {
      ...item,
      patient: item.patientName,
      patientId: item.patientUid,
      doctor: item.doctorName,
      code: item.requestId,
      appointmentId: item.requestId,
      requestedDate: item.date,
      requestedTime: item.time,
      branch: branch?.name || '',
      clinic: branch?.name || '',
      /** Only for doctors who cannot yet confirm for themselves. */
      canApprove: item.status === 'pending' && !store.doctorHasLogin(item.doctorId),
    };
  }

  function stats(items) {
    const today = todayKey(store.branchZone(items[0]?.branchId));
    const count = (status) => items.filter((a) => a.status === status).length;
    return [
      { id: 'today', icon: 'calendar-outline', value: pad(items.filter((a) => a.date === today && a.status !== 'canceled').length), label: "Today's Appointments" },
      { id: 'upcoming', icon: 'time-outline', value: pad(count('upcoming')), label: 'Confirmed Appointments' },
      { id: 'pending', icon: 'calendar-number-outline', value: pad(count('pending')), label: 'Awaiting Confirmation' },
      { id: 'canceled', icon: 'close-circle-outline', value: pad(count('canceled')), label: 'Canceled Bookings' },
    ];
  }

  // ── Doctors ──
  function doctorView(branchId, doctor) {
    const branch = branchInfo(branchId);
    const all = store.doctorAppointments(doctor.id);
    const { weeklySchedule } = store.doctorSchedule(doctor.id);
    const today = todayKey(store.branchZone(doctor.branchId));
    const hours = weeklySchedule[DAYS[new Date(`${today}T00:00:00`).getDay()]];
    const working = Boolean(hours?.enabled);
    const treatments = store
      .branchTreatments(branchId)
      .filter((t) => (t.doctorIds?.length ? t.doctorIds.includes(doctor.id) : t.department === doctor.department))
      .map((t) => treatmentSummary(branchId, t));
    return {
      id: doctor.id,
      name: doctor.name,
      specialty: doctor.specialty,
      department: doctor.department,
      specialtyCategory: doctor.department,
      photo: doctor.photo || null,
      status: doctor.status,
      contact: doctor.contact || { phone: '', email: doctor.email || '' },
      availability: working ? 'Available' : 'Unavailable',
      branchId: doctor.branchId,
      branchName: branch?.name || '',
      branch: branch?.name || '',
      clinic: branch,
      consults: all.filter((a) => a.status === 'completed').length,
      hasLogin: store.doctorHasLogin(doctor.id),
      weeklySchedule,
      schedule: { start: hours?.start || '', end: hours?.end || '', date: null },
      workingDays: Object.keys(DAY_LABELS)
        .filter((key) => weeklySchedule[key]?.enabled)
        .map((key) => ({ key, label: DAY_LABELS[key], start: weeklySchedule[key].start, end: weeklySchedule[key].end })),
      todayHours: { start: working ? hours.start : null, end: working ? hours.end : null, working },
      todayAppointments: all
        .filter((a) => a.date === today && a.status !== 'canceled')
        .map((a) => ({ id: a.id, treatment: a.treatment, time: a.time, status: a.status, patient: a.patientName })),
      treatments,
      treatmentList: treatments,
    };
  }

  const listDoctors = (branchId) => store.branchDoctors(branchId).map((d) => doctorView(branchId, d));

  // ── Treatments ──
  function treatmentSummary(branchId, treatment) {
    const region = regionOf(branchId);
    const price = Math.round(Number(treatment.price || 0) * region.factor);
    return {
      id: treatment.id,
      name: treatment.name,
      description: treatment.description || '',
      category: treatment.department,
      department: treatment.department,
      departmentLabel: treatment.department,
      departmentTitle: `${treatment.department} Department`,
      durationMin: treatment.durationMin,
      duration: `${treatment.durationMin} Minutes`,
      durationLabel: `${treatment.durationMin} min`,
      price,
      currency: region.currency,
      priceLabel: `${region.currency} ${price.toLocaleString('en-US')}`,
      unit: 'Per Session',
      session: `${treatment.sessions} Session`,
      sessions: treatment.sessions,
      status: 'active',
      branchId,
      region: region.key,
      imageKey: 'treatmentimage',
      imageUri: treatment.imageUri || null,
      custom: Boolean(treatment.branchId),
    };
  }

  function treatmentView(branchId, treatment) {
    const doctors = store
      .branchDoctors(branchId)
      .filter((d) =>
        treatment.doctorIds?.length ? treatment.doctorIds.includes(d.id) : d.department === treatment.department
      );
    return {
      ...treatmentSummary(branchId, treatment),
      doctorIds: doctors.map((d) => d.id),
      doctors: doctors.map((d) => ({ id: d.id, name: d.name, specialty: d.specialty, photo: d.photo || null, branchId })),
    };
  }

  function listTreatments(branchId) {
    const region = regionOf(branchId);
    return {
      categories: ['All', ...DEPARTMENTS],
      departments: DEPARTMENTS,
      currency: region.currency,
      region: region.key,
      branch: branchInfo(branchId),
      items: store.branchTreatments(branchId).map((t) => treatmentView(branchId, t)),
    };
  }

  /** Validate the manager form and convert the local price back to the base price. */
  function treatmentInput(branchId, body, current = null) {
    const fail = (message) => {
      throw Object.assign(new Error(message), { code: 'INVALID_TREATMENT' });
    };
    const value = (key, fallback) => (body[key] !== undefined ? body[key] : fallback);
    const name = String(value('name', current?.name) || '').trim();
    const department = String(body.department || body.category || current?.department || '').trim();
    const durationMin = Math.round(
      Number(body.durationMin ?? String(body.duration || '').match(/\d+/)?.[0] ?? current?.durationMin)
    );
    const sessions = Math.round(
      Number(String(body.sessions ?? body.session ?? current?.sessions ?? '1').match(/\d+/)?.[0] || 1)
    );
    if (!name) fail('Treatment name is required.');
    if (!department) fail('Select a treatment department.');
    if (!(durationMin > 0 && durationMin <= 600)) fail('Enter a duration in minutes.');
    const input = {
      name,
      department,
      description: String(value('description', current?.description) || '').trim(),
      durationMin,
      sessions: Math.max(1, sessions),
    };
    if (body.price !== undefined) {
      const local = Number(body.price);
      if (!Number.isFinite(local) || local < 0) fail('Enter a valid treatment price.');
      input.price = local / regionOf(branchId).factor;
    } else if (current) input.price = current.price;
    else fail('Enter a valid treatment price.');
    if (Array.isArray(body.doctorIds)) {
      const own = new Set(store.branchDoctors(branchId).map((d) => d.id));
      const chosen = body.doctorIds.map(String).filter((id) => own.has(id));
      // The screens send back the whole department list on every save. Storing
      // that would stop doctors added later from ever offering the treatment,
      // so only a real hand-picked subset is kept.
      const wholeDepartment = (name) => {
        const ids = store.branchDoctors(branchId).filter((d) => d.department === name).map((d) => d.id);
        return ids.length === chosen.length && ids.every((id) => chosen.includes(id));
      };
      const unchanged = wholeDepartment(department) || (current && wholeDepartment(current.department));
      input.doctorIds = unchanged ? [] : chosen;
    }
    if (body.imageUri !== undefined) input.imageUri = body.imageUri ? String(body.imageUri) : null;
    return input;
  }

  // ── Appointments and requests ──
  const appointments = (branchId) => store.branchAppointments(branchId).map((a) => appointmentView(branchId, a));

  async function requestView(branchId, item) {
    const contact = await contactFor(item.patientUid, item.patientName);
    const region = regionOf(branchId);
    return {
      ...appointmentView(branchId, item),
      status: requestStatus(item),
      patientPhone: contact.phone,
      patientEmail: contact.email,
      price: Math.round(Number(item.basePrice || 0) * region.factor),
      priceLabel: `${region.currency} ${Math.round(Number(item.basePrice || 0) * region.factor).toLocaleString('en-US')}`,
    };
  }

  function listRequests(branchId) {
    const items = store
      .branchAppointments(branchId)
      .filter((a) => a.status !== 'completed')
      .map((a) => ({ ...appointmentView(branchId, a), status: requestStatus(a) }));
    const counts = { all: items.length, pending: 0, approved: 0, rescheduled: 0, rejected: 0 };
    for (const item of items) if (counts[item.status] !== undefined) counts[item.status] += 1;
    return { items, counts };
  }

  async function getRequest(branchId, id) {
    const item = store.branchAppointments(branchId).find((a) => a.id === id);
    return item ? requestView(branchId, item) : null;
  }

  // ── Patients ──
  function groupedPatients(branchId) {
    const grouped = new Map();
    for (const item of store.branchAppointments(branchId)) {
      if (!grouped.has(item.patientUid)) grouped.set(item.patientUid, []);
      grouped.get(item.patientUid).push(item);
    }
    return grouped;
  }

  async function patientSummary(branchId, uid, list) {
    const latest = list[list.length - 1];
    const contact = await contactFor(uid, latest.patientName);
    const completed = list.filter((a) => a.status === 'completed');
    return {
      id: uid,
      name: contact.name,
      category: latest.treatment,
      treatment: latest.treatment,
      consults: completed.length,
      phone: contact.phone,
      email: contact.email,
      gender: contact.gender,
      status: 'Registered Patient',
      branchId,
      branchName: branchInfo(branchId)?.name || '',
      lastVisit: completed.length ? completed[completed.length - 1].date : null,
      doctor: latest.doctorName,
    };
  }

  async function listPatients(branchId) {
    const items = await Promise.all(
      [...groupedPatients(branchId)].map(([uid, list]) => patientSummary(branchId, uid, list))
    );
    items.sort((a, b) => a.name.localeCompare(b.name));
    const region = regionOf(branchId);
    return {
      categories: ['All', ...new Set(items.map((item) => item.category))],
      currency: region.currency,
      region: region.key,
      branch: branchInfo(branchId),
      items,
    };
  }

  async function getPatient(branchId, uid) {
    const list = groupedPatients(branchId).get(uid);
    if (!list) return null;
    const summary = await patientSummary(branchId, uid, list);
    const region = regionOf(branchId);
    const mapped = list.map((a) => {
      const price = Math.round(Number(a.basePrice || 0) * region.factor);
      const day = new Date(`${a.date}T00:00:00`).toLocaleDateString('en-US', { weekday: 'long' });
      return {
        ...appointmentView(branchId, a),
        day,
        dayLabel: day,
        price,
        currency: region.currency,
        priceLabel: `${region.currency} ${price.toLocaleString('en-US')}`,
        unit: 'Per Session',
      };
    });
    const upcoming = mapped.filter((a) => a.status === 'pending' || a.status === 'upcoming');
    const completed = mapped.filter((a) => a.status === 'completed').reverse();
    return {
      ...summary,
      region: region.key,
      currency: region.currency,
      photo: null,
      stats: { total: mapped.length, completed: completed.length, upcoming: upcoming.length },
      upcoming,
      completed,
    };
  }

  // ── Dashboard ──
  function dashboard(branchId) {
    const branch = branchInfo(branchId);
    if (!branch) return null;
    const all = appointments(branchId);
    const pending = listRequests(branchId).items.filter((a) => a.status === 'pending' || a.status === 'rescheduled');
    const doctors = listDoctors(branchId).sort((a, b) => b.consults - a.consults);
    const zone = store.branchZone(branchId);
    const period = todayKey(zone).slice(0, 7);
    const sessions = new Map();
    for (const a of all) {
      if (a.status === 'canceled' || !a.date.startsWith(period)) continue;
      sessions.set(a.treatment, (sessions.get(a.treatment) || 0) + 1);
    }
    const names = new Map(store.branchTreatments(branchId).map((t) => [t.id, t.name]));
    const targets = new Map(
      store
        .quotas()
        .filter((q) => q.branchId === store.branchKey(branchId) && names.has(q.treatmentId))
        .map((q) => [names.get(q.treatmentId), q.target])
    );
    const treatments = [...new Set([...targets.keys(), ...sessions.keys()])]
      .map((name) => {
        const count = sessions.get(name) || 0;
        const quota = targets.get(name) || null;
        return {
          id: name.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
          name,
          period,
          sessions: count,
          quota,
          progress: quota ? Math.min(1, count / quota) : 0,
          remaining: quota ? Math.max(0, quota - count) : null,
          quotaConfigured: Boolean(quota),
        };
      })
      .sort((a, b) => b.sessions - a.sessions);
    return {
      clinic: branch,
      stats: stats(all),
      appointments: all.filter((a) => a.date >= todayKey(zone) && a.status !== 'canceled').slice(0, 5),
      appointmentRequests: pending,
      pendingApprovals: pending.length,
      doctors,
      treatments,
      doctorsOnRoster: doctors.length,
      managers: [],
      alerts: [],
    };
  }

  return {
    DEPARTMENTS,
    dashboard,
    stats,
    appointments,
    listRequests,
    getRequest,
    requestView,
    listDoctors,
    doctorView,
    listTreatments,
    treatmentView,
    treatmentInput,
    listPatients,
    getPatient,
  };
}

module.exports = { createManagerService };
