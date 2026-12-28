/**
 * Super-admin console. Every route is new and limited to role super_admin.
 * Patient, doctor, manager and head-office admin routes are not registered here,
 * so the mobile app keeps the same API it already uses.
 *
 * Issues live under their own Redis key. They are not mixed into appointments,
 * profiles, or notification feeds.
 */
const ISSUES_KEY = 'super:issues:v1';
const ISSUE_CAP = 2000;
const STATUSES = new Set(['open', 'pending', 'resolved']);
const PRIORITIES = new Set(['normal', 'high']);
const SUBJECTS = new Set([
  'patient', 'doctor', 'branch', 'appointment', 'general',
  'application', 'user', 'clinic_manager', 'admin',
]);
const STAFF_ROLES = ['super_admin', 'admin', 'clinic_manager', 'doctor'];
const ROLE_WORD = {
  super_admin: 'super admin',
  admin: 'admin',
  clinic_manager: 'clinic manager',
  doctor: 'doctor',
};
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const WEEKDAY_LABELS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function todayKey() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

const text = (value, max) => String(value || '').trim().slice(0, max);

function tracking(list) {
  return {
    open: list.filter((item) => item.status === 'open').length,
    pending: list.filter((item) => item.status === 'pending').length,
    resolved: list.filter((item) => item.status === 'resolved').length,
  };
}

function csvCell(value) {
  const raw = String(value ?? '');
  const safe = /^[=+\-@]/.test(raw) ? `'${raw}` : raw;
  return /[",\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

function toCsv(columns, records) {
  const header = columns.map((column) => csvCell(column.label)).join(',');
  const lines = records.map((record) => columns.map((column) => csvCell(record[column.key])).join(','));
  return [header, ...lines].join('\n');
}

function registerSuperConsole(app, {
  superOnly,
  store,
  storage,
  users,
  admin,
  redis,
  audit,
  files,
  notifications,
  ApiError,
  sendSetupLink,
  mailConfigured,
}) {
  const invalid = (message) => {
    throw new ApiError(400, 'INVALID_INPUT', message);
  };
  const missing = (message) => {
    throw new ApiError(404, 'NOT_FOUND', message);
  };

  const liveDoctors = () => store.allDoctors().filter((doctor) => !doctor.seeded);
  const liveBranches = () => store.branches().filter((branch) => !branch.seeded);

  async function staff(role) {
    if (typeof users.listStaff !== 'function') return [];
    try {
      const rows = await users.listStaff(role);
      return Array.isArray(rows) ? rows : [];
    } catch {
      return [];
    }
  }

  async function loadIssues() {
    try {
      // The database when there is one; Redis still answers for issues saved before the move.
      const stored = storage?.kv ? await storage.kv.get(ISSUES_KEY) : null;
      const raw = stored ? null : await redis.get(ISSUES_KEY);
      const parsed = stored || (raw ? JSON.parse(raw) : []);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  async function saveIssues(items) {
    const kept = items.slice(0, ISSUE_CAP);
    if (storage?.kv) await storage.kv.set(ISSUES_KEY, kept);
    else await redis.set(ISSUES_KEY, JSON.stringify(kept));
  }

  function forPatient(issues, uid) {
    return issues.filter((issue) => issue.patientUid === uid || (issue.subjectType === 'patient' && issue.subjectId === uid));
  }
  function forDoctor(issues, id) {
    return issues.filter((issue) => issue.doctorId === id || (issue.subjectType === 'doctor' && issue.subjectId === id));
  }
  function forBranch(issues, id) {
    return issues.filter((issue) => issue.branchId === id || (issue.subjectType === 'branch' && issue.subjectId === id));
  }
  function forAppointment(issues, id) {
    return issues.filter((issue) => issue.subjectType === 'appointment' && issue.subjectId === id);
  }

  function appointmentProblems(item) {
    const reasons = [];
    const today = todayKey();
    if (item.status === 'canceled') reasons.push(item.cancelReason ? `Cancelled: ${item.cancelReason}` : 'Cancelled');
    if (item.status === 'pending' && item.date && item.date < today) reasons.push('Still pending after the appointment date');
    if (
      item.status === 'pending' &&
      item.createdAt &&
      Date.parse(item.createdAt) < Date.now() - 24 * 3600 * 1000 &&
      item.date >= today
    ) {
      reasons.push('Waiting for confirmation for more than a day');
    }
    if (item.status === 'upcoming' && item.date && item.date < today) reasons.push('Confirmed appointment is still open after its date');
    return reasons;
  }

  function appointmentCard(item) {
    const branch = item.branchId ? store.branch(item.branchId) : null;
    const doctor = item.doctorId ? store.allDoctors().find((entry) => entry.id === item.doctorId) : null;
    const document = item.document
      ? { id: item.document.id, name: item.document.name, mimeType: item.document.mimeType, size: item.document.size || 0 }
      : null;
    return {
      id: item.id,
      requestId: item.requestId || '',
      patientUid: item.patientUid,
      patientName: item.patientName,
      doctorId: item.doctorId,
      doctorName: item.doctorName,
      treatment: item.treatment,
      department: item.department || '',
      branchId: branch?.id || item.branchId || '',
      branchName: branch?.name || '',
      branchListed: Boolean(branch && !branch.seeded),
      doctorListed: Boolean(doctor && !doctor.seeded),
      region: branch?.region || '',
      date: item.date,
      dateLabel: item.dateLabel || item.date,
      time: item.time,
      status: item.status,
      cancelReason: item.cancelReason || '',
      createdAt: item.createdAt || null,
      updatedAt: item.updatedAt || null,
      confirmedAt: item.confirmedAt || null,
      completedAt: item.completedAt || null,
      document,
      problems: appointmentProblems(item),
    };
  }

  function pushEvent(events, at, label) {
    if (!at) return;
    events.push({ at, text: label });
  }

  function activityFor(appointments, issues, extra = []) {
    const events = [...extra];
    for (const item of appointments) {
      pushEvent(events, item.createdAt, `Requested ${item.treatment} with ${item.doctorName}`);
      pushEvent(events, item.confirmedAt, `Confirmed ${item.treatment} for ${item.dateLabel || item.date}`);
      pushEvent(events, item.completedAt, `Completed ${item.treatment}`);
      if (item.status === 'canceled') pushEvent(events, item.updatedAt, `Cancelled ${item.treatment}`);
    }
    for (const issue of issues) {
      pushEvent(events, issue.createdAt, `Issue opened: ${issue.title}`);
      if (issue.status === 'resolved') pushEvent(events, issue.resolvedAt || issue.updatedAt, `Issue resolved: ${issue.title}`);
    }
    return events.sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, 40);
  }

  async function patientRecords() {
    const accounts = await staff('patient');
    const byUid = new Map();
    for (const item of store.allAppointments()) {
      if (!item.patientUid || String(item.patientUid).startsWith('deleted-')) continue;
      if (!byUid.has(item.patientUid)) byUid.set(item.patientUid, []);
      byUid.get(item.patientUid).push(item);
    }
    for (const account of accounts) {
      if (account?.uid && !byUid.has(account.uid)) byUid.set(account.uid, []);
    }
    const accountByUid = new Map(accounts.filter((account) => account?.uid).map((account) => [account.uid, account]));
    const issues = await loadIssues();
    const items = [];
    for (const [uid, list] of byUid) {
      const profile = (await storage.getProfile(uid).catch(() => null)) || {};
      const account = accountByUid.get(uid);
      const latest = [...list].sort((a, b) => `${b.date || ''}${b.time || ''}`.localeCompare(`${a.date || ''}${a.time || ''}`))[0];
      const branch = latest?.branchId ? store.branch(latest.branchId) : null;
      const related = forPatient(issues, uid);
      const completed = list.filter((item) => item.status === 'completed');
      items.push({
        id: uid,
        name: profile.name || account?.name || latest?.patientName || 'Patient',
        email: account?.email || '',
        phone: profile.phone || '',
        gender: profile.gender || '',
        region: profile.region || branch?.region || '',
        branchRegion: branch?.region || '',
        branchId: branch?.id || '',
        branchName: branch?.name || '',
        branchListed: Boolean(branch && !branch.seeded),
        appointments: list.length,
        lastVisit: completed.length ? completed[completed.length - 1].date : null,
        disabled: Boolean(account?.disabled),
        lastSignIn: account?.lastSignIn || null,
        tracking: tracking(related),
      });
    }
    items.sort((a, b) => a.name.localeCompare(b.name));
    return { items, issues };
  }

  async function patientDetail(uid) {
    const { items, issues } = await patientRecords();
    const summary = items.find((item) => item.id === uid);
    if (!summary) return null;
    let email = summary.email;
    if (!email && typeof users.getUserEmail === 'function') {
      email = (await users.getUserEmail(uid).catch(() => '')) || '';
    }
    const appointments = store.listAppointments(uid).map(appointmentCard);
    const related = forPatient(issues, uid);
    const medical = store.getMedical(uid);
    const documents = store.listDocuments(uid).map((doc) => ({
      id: doc.id,
      name: doc.name,
      mimeType: doc.mimeType,
      size: doc.size || 0,
      uploadedAt: doc.uploadedAt || null,
      appointmentId: doc.appointmentId || '',
    }));
    const extra = [];
    if (summary.lastSignIn) pushEvent(extra, summary.lastSignIn, 'Signed in');
    if (medical.updatedAt) pushEvent(extra, medical.updatedAt, 'Medical record updated');
    return {
      ...summary,
      email,
      medical: { ...medical, documents },
      appointments,
      issues: related,
      tracking: tracking(related),
      activity: activityFor(appointments, related, extra),
    };
  }

  function doctorAvailability(doctor) {
    const schedule = store.doctorSchedule(doctor.id);
    const today = todayKey();
    const onLeave = (schedule.leaves || []).some(
      (leave) => leave.status === 'approved' && leave.leaveFrom && today >= leave.leaveFrom && today <= (leave.leaveTo || leave.leaveFrom)
    );
    const hours = schedule.weeklySchedule?.[WEEKDAYS[new Date().getDay()]];
    let label = 'Unavailable';
    if (onLeave) label = 'On leave';
    else if (hours?.enabled) label = 'Available';
    return {
      label,
      today: hours ? { enabled: Boolean(hours.enabled), start: hours.start || '', end: hours.end || '' } : null,
      weekly: WEEKDAY_LABELS.map((day, index) => {
        const slot = schedule.weeklySchedule?.[WEEKDAYS[index]] || {};
        return { label: day, enabled: Boolean(slot.enabled), start: slot.start || '', end: slot.end || '' };
      }),
      leaves: (schedule.leaves || []).map((leave) => ({
        id: leave.id,
        status: leave.status,
        from: leave.leaveFrom || '',
        to: leave.leaveTo || '',
        reason: leave.reason || '',
      })),
    };
  }

  function accountFor(doctor, accounts) {
    const mail = (value) => String(value || '').trim().toLowerCase();
    return (
      accounts.find((account) => account.doctorId === doctor.id) ||
      accounts.find((account) => !account.doctorId && doctor.email && mail(account.email) === mail(doctor.email)) ||
      null
    );
  }

  async function doctorRecords() {
    const accounts = await staff('doctor');
    const issues = await loadIssues();
    const items = liveDoctors().map((doctor) => {
      const branch = store.branch(doctor.branchId);
      const appointments = store.doctorAppointments(doctor.id);
      const account = accountFor(doctor, accounts);
      const availability = doctorAvailability(doctor);
      return {
        id: doctor.id,
        name: doctor.name,
        specialty: doctor.specialty || '',
        department: doctor.department || '',
        status: doctor.status || 'active',
        photo: doctor.photo || null,
        email: account?.email || doctor.contact?.email || doctor.email || '',
        phone: doctor.contact?.phone || '',
        region: branch?.region || '',
        branchId: branch?.id || doctor.branchId || '',
        branchName: branch?.name || '',
        branchListed: Boolean(branch && !branch.seeded),
        availability: availability.label,
        appointments: appointments.length,
        disabled: Boolean(account?.disabled),
        hasLogin: store.doctorHasLogin(doctor.id),
        lastSignIn: account?.lastSignIn || null,
        tracking: tracking(forDoctor(issues, doctor.id)),
      };
    });
    items.sort((a, b) => a.branchName.localeCompare(b.branchName) || a.name.localeCompare(b.name));
    return { items, issues };
  }

  async function doctorDetail(id) {
    const doctor = store.allDoctors().find((item) => item.id === id);
    if (!doctor || doctor.seeded) return null;
    const { items, issues } = await doctorRecords();
    const summary = items.find((item) => item.id === id);
    const appointments = store.doctorAppointments(id).map(appointmentCard).reverse();
    const related = forDoctor(issues, id);
    const availability = doctorAvailability(doctor);
    const extra = [];
    if (summary.lastSignIn) pushEvent(extra, summary.lastSignIn, 'Signed in');
    return {
      ...summary,
      availabilityDetail: availability,
      appointments,
      issues: related,
      tracking: tracking(related),
      activity: activityFor(appointments, related, extra),
    };
  }

  async function knownPatient(uid) {
    if (store.allAppointments().some((item) => item.patientUid === uid)) return { uid };
    const account = (await staff('patient')).find((item) => item.uid === uid);
    return account || null;
  }

  function blankSubject(name) {
    return { subjectId: '', subjectName: name, region: '', branchId: '', branchName: '', patientUid: '', doctorId: '' };
  }

  async function resolveSubject(type, id) {
    if (type === 'general') return blankSubject('Platform');
    if (type === 'application') return blankSubject('Application');
    if (!id) invalid('Choose who this issue is about.');
    if (type === 'clinic_manager' || type === 'admin' || type === 'user') {
      const roles = type === 'clinic_manager'
        ? ['clinic_manager']
        : type === 'admin'
          ? ['admin', 'super_admin']
          : ['patient', 'doctor', 'clinic_manager', 'admin', 'super_admin'];
      let person = null;
      let role = type;
      for (const candidate of roles) {
        const hit = (await staff(candidate)).find((item) => item.uid === id);
        if (hit) {
          person = hit;
          role = candidate;
          break;
        }
      }
      if (!person && type === 'user') {
        const known = await knownPatient(id);
        if (known) {
          const profile = (await storage.getProfile(id).catch(() => null)) || {};
          person = { uid: id, name: profile.name || known.name || 'Patient', branchId: null, doctorId: '' };
        }
      }
      if (!person) invalid('Account not found.');
      const branch = person.branchId ? store.branch(person.branchId) : null;
      return {
        subjectId: person.uid,
        subjectName: person.name || person.email || role,
        region: branch?.region || '',
        branchId: branch?.id || person.branchId || '',
        branchName: branch?.name || '',
        patientUid: role === 'patient' ? person.uid : '',
        doctorId: person.doctorId || '',
      };
    }
    if (type === 'branch') {
      const branch = store.branch(id);
      if (!branch) invalid('Branch not found.');
      return { subjectId: branch.id, subjectName: branch.name, region: branch.region, branchId: branch.id, branchName: branch.name, patientUid: '', doctorId: '' };
    }
    if (type === 'doctor') {
      const doctor = store.allDoctors().find((item) => item.id === id);
      if (!doctor) invalid('Doctor not found.');
      const branch = store.branch(doctor.branchId);
      return {
        subjectId: doctor.id,
        subjectName: doctor.name,
        region: branch?.region || '',
        branchId: branch?.id || '',
        branchName: branch?.name || '',
        patientUid: '',
        doctorId: doctor.id,
      };
    }
    if (type === 'appointment') {
      const item = store.allAppointments().find((entry) => entry.id === id);
      if (!item) invalid('Appointment not found.');
      const branch = store.branch(item.branchId);
      return {
        subjectId: item.id,
        subjectName: `${item.patientName} · ${item.treatment}`,
        region: branch?.region || '',
        branchId: branch?.id || '',
        branchName: branch?.name || '',
        patientUid: item.patientUid,
        doctorId: item.doctorId,
      };
    }
    if (type === 'patient') {
      const known = await knownPatient(id);
      if (!known) invalid('Patient not found.');
      const latest = store
        .allAppointments()
        .filter((item) => item.patientUid === id)
        .sort((a, b) => `${b.date || ''}`.localeCompare(`${a.date || ''}`))[0];
      const branch = latest ? store.branch(latest.branchId) : null;
      const profile = (await storage.getProfile(id).catch(() => null)) || {};
      return {
        subjectId: id,
        subjectName: profile.name || known.name || latest?.patientName || 'Patient',
        region: profile.region || branch?.region || '',
        branchId: branch?.id || '',
        branchName: branch?.name || '',
        patientUid: id,
        doctorId: latest?.doctorId || '',
      };
    }
    invalid('Choose what this issue is about.');
  }

  async function subjectsFrom(patientItems) {
    const appointments = store
      .allAppointments()
      .slice()
      .reverse()
      .slice(0, 200)
      .map((item) => ({
        id: item.id,
        label: `${item.patientName} · ${item.treatment} · ${item.date}`,
      }));
    const [managers, admins, supers, doctorAccounts, patients] = await Promise.all([
      staff('clinic_manager'),
      staff('admin'),
      staff('super_admin'),
      staff('doctor'),
      staff('patient'),
    ]);
    const named = (person, role) => ({ id: person.uid, name: person.name || person.email, role });
    const users = [];
    const seen = new Set();
    for (const entry of [
      ...patientItems.map((item) => ({ id: item.id, name: item.name, role: 'patient' })),
      ...patients.map((item) => named(item, 'patient')),
      ...doctorAccounts.map((item) => named(item, 'doctor')),
      ...managers.map((item) => named(item, 'clinic_manager')),
      ...admins.map((item) => named(item, 'admin')),
      ...supers.map((item) => named(item, 'super_admin')),
    ]) {
      if (!entry.id || seen.has(entry.id)) continue;
      seen.add(entry.id);
      users.push(entry);
    }
    return {
      patients: patientItems.map((item) => ({ id: item.id, name: item.name })),
      doctors: liveDoctors().map((doctor) => ({ id: doctor.id, name: doctor.name })),
      branches: liveBranches().map((branch) => ({ id: branch.id, name: branch.name, region: branch.region })),
      appointments,
      managers: managers.map((item) => ({ id: item.uid, name: item.name || item.email })),
      admins: [...admins, ...supers].map((item) => ({ id: item.uid, name: item.name || item.email })),
      users,
    };
  }

  async function announce(payload) {
    if (typeof notifications.publishSuper !== 'function') return;
    try {
      await notifications.publishSuper(payload);
    } catch {
      /* the issue itself is already saved */
    }
  }

  function issueNotice(issue) {
    return {
      id: issue.id,
      kind: 'issue',
      title: issue.title,
      body: issue.body,
      at: issue.updatedAt,
      region: issue.region,
      branchName: issue.branchName,
      who: issue.subjectName,
      role: issue.status,
      subjectType: issue.subjectType,
      subjectId: issue.subjectId,
    };
  }

  function pendingLeaves() {
    const items = [];
    for (const doctor of liveDoctors()) {
      const branch = store.branch(doctor.branchId);
      for (const leave of doctorAvailability(doctor).leaves) {
        if (leave.status !== 'pending') continue;
        items.push({
          id: leave.id,
          kind: 'leave',
          title: `Leave request · ${doctor.name}`,
          body: leave.reason || `${leave.from || 'Dates pending'} to ${leave.to || leave.from || ''}`.trim(),
          status: 'pending',
          subjectType: 'doctor',
          subjectId: doctor.id,
          subjectName: doctor.name,
          region: branch?.region || '',
          branchName: branch?.name || '',
        });
      }
    }
    return items;
  }

  app.get('/api/super/home', ...superOnly, async (_req, res) => {
    let redisOk = true;
    try {
      await redis.ping();
    } catch {
      redisOk = false;
    }
    const [supers, admins, managers, patients, issues, dash] = await Promise.all([
      staff('super_admin'),
      staff('admin'),
      staff('clinic_manager'),
      patientRecords(),
      loadIssues(),
      admin.dashboard(''),
    ]);
    const appointments = store.allAppointments().map(appointmentCard);
    const openIssues = issues.filter((issue) => issue.status !== 'resolved');
    res.json({
      ok: true,
      checkedAt: new Date().toISOString(),
      services: { api: true, redis: redisOk, mail: Boolean(mailConfigured) },
      accounts: {
        superAdmins: supers.length,
        admins: admins.length,
        managers: managers.length,
        doctors: liveDoctors().length,
        patients: patients.items.length,
      },
      branches: liveBranches().length,
      regions: store.regions.map((region) => region.key),
      appointments: {
        total: appointments.length,
        pending: appointments.filter((item) => item.status === 'pending').length,
        upcoming: appointments.filter((item) => item.status === 'upcoming').length,
        completed: appointments.filter((item) => item.status === 'completed').length,
        canceled: appointments.filter((item) => item.status === 'canceled').length,
        problems: appointments.filter((item) => item.problems.length).length,
      },
      tracking: tracking(issues),
      attention: dash.attention.filter((item) => liveBranches().some((branch) => branch.id === item.branchId)),
      unresolved: [
        ...openIssues.map((issue) => ({ ...issue, kind: 'issue' })),
        ...dash.attention.filter((item) => liveBranches().some((branch) => branch.id === item.branchId)).map((item) => {
          const branch = store.branch(item.branchId);
          return {
            id: item.id,
            kind: 'operations',
            title: item.title,
            body: item.body,
            status: 'open',
            subjectType: 'branch',
            subjectId: item.branchId,
            branchName: branch?.name || '',
            region: branch?.region || '',
          };
        }),
        ...pendingLeaves(),
      ],
    });
  });

  app.get('/api/super/patients', ...superOnly, async (_req, res) => {
    const { items } = await patientRecords();
    res.json({
      ok: true,
      regions: store.regions.map((region) => region.key),
      branches: liveBranches().map((branch) => ({ id: branch.id, name: branch.name, region: branch.region })),
      items,
    });
  });

  app.get('/api/super/patients/:id', ...superOnly, (req, _res, next) => { audit.record(req.user, 'super.read-patient', { target: req.params.id }); next(); }, async (req, res) => {
    const item = await patientDetail(req.params.id);
    if (!item) missing('Patient not found.');
    res.json({ ok: true, item });
  });

  app.get('/api/super/doctors', ...superOnly, async (_req, res) => {
    const { items } = await doctorRecords();
    res.json({
      ok: true,
      regions: store.regions.map((region) => region.key),
      branches: liveBranches().map((branch) => ({ id: branch.id, name: branch.name, region: branch.region })),
      items,
    });
  });

  app.get('/api/super/doctors/:id', ...superOnly, async (req, res) => {
    const item = await doctorDetail(req.params.id);
    if (!item) missing('Doctor not found.');
    res.json({ ok: true, item });
  });

  app.get('/api/super/branches', ...superOnly, async (_req, res) => {
    const [items, issues] = await Promise.all([admin.listBranches(''), loadIssues()]);
    res.json({
      ok: true,
      regions: store.regions.map((region) => region.key),
      items: items.filter((branch) => !branch.seeded).map((branch) => ({ ...branch, tracking: tracking(forBranch(issues, branch.id)) })),
    });
  });

  app.get('/api/super/branches/:id', ...superOnly, async (req, res) => {
    const item = await admin.getBranch(req.params.id);
    if (!item || item.seeded) missing('Branch not found.');
    const issues = forBranch(await loadIssues(), item.id);
    res.json({ ok: true, item: { ...item, issues, tracking: tracking(issues) } });
  });

  app.get('/api/super/appointments', ...superOnly, (_req, res) => {
    const items = store
      .allAppointments()
      .map(appointmentCard)
      .sort((a, b) => `${b.date}${b.time}`.localeCompare(`${a.date}${a.time}`));
    res.json({ ok: true, regions: store.regions.map((region) => region.key), items });
  });

  app.get('/api/super/appointments/:id', ...superOnly, async (req, res) => {
    const found = store.allAppointments().find((item) => item.id === req.params.id);
    if (!found) missing('Appointment not found.');
    const issues = forAppointment(await loadIssues(), found.id);
    res.json({
      ok: true,
      item: {
        ...appointmentCard(found),
        notes: found.notes || '',
        visitNotes: found.visitNotes || '',
        issues,
        tracking: tracking(issues),
      },
    });
  });

  app.get('/api/super/issues', ...superOnly, async (_req, res) => {
    const [{ items }, issues] = await Promise.all([patientRecords(), loadIssues()]);
    const sorted = [...issues].sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    const live = await notificationItems();
    res.json({
      ok: true,
      tracking: tracking(issues),
      subjects: await subjectsFrom(items),
      items: sorted,
      signals: live.filter((item) => item.kind !== 'issue').slice(0, 40),
    });
  });

  app.post('/api/super/issues', ...superOnly, async (req, res) => {
    const title = text(req.body?.title, 140);
    const body = text(req.body?.body, 2000);
    const status = text(req.body?.status || 'open', 20).toLowerCase();
    const priority = text(req.body?.priority || 'normal', 20).toLowerCase();
    const subjectType = text(req.body?.subjectType || 'general', 20).toLowerCase();
    if (title.length < 3) invalid('Enter an issue title.');
    if (!STATUSES.has(status)) invalid('Choose open, pending, or resolved.');
    if (!PRIORITIES.has(priority)) invalid('Choose a priority.');
    if (!SUBJECTS.has(subjectType)) invalid('Choose what this issue is about.');
    const existing = await loadIssues();
    if (existing.length >= ISSUE_CAP) invalid('The issue list is full. Resolve and remove older issues first.');
    const subject = await resolveSubject(subjectType, text(req.body?.subjectId, 80));
    const now = new Date().toISOString();
    const issue = {
      id: `iss-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      title,
      body,
      status,
      priority,
      subjectType,
      ...subject,
      createdAt: now,
      updatedAt: now,
      resolvedAt: status === 'resolved' ? now : null,
      createdBy: req.user.email || req.user.uid,
    };
    existing.unshift(issue);
    await saveIssues(existing);
    await audit.record(req.user, 'issue.create', { target: issue.id });
    await announce(issueNotice(issue));
    res.status(201).json({ ok: true, item: issue });
  });

  app.patch('/api/super/issues/:id', ...superOnly, async (req, res) => {
    const issues = await loadIssues();
    const issue = issues.find((item) => item.id === req.params.id);
    if (!issue) missing('Issue not found.');
    if (req.body?.title !== undefined) {
      const title = text(req.body.title, 140);
      if (title.length < 3) invalid('Enter an issue title.');
      issue.title = title;
    }
    if (req.body?.body !== undefined) issue.body = text(req.body.body, 2000);
    if (req.body?.priority !== undefined) {
      const priority = text(req.body.priority, 20).toLowerCase();
      if (!PRIORITIES.has(priority)) invalid('Choose a priority.');
      issue.priority = priority;
    }
    if (req.body?.status !== undefined) {
      const status = text(req.body.status, 20).toLowerCase();
      if (!STATUSES.has(status)) invalid('Choose open, pending, or resolved.');
      issue.status = status;
      issue.resolvedAt = status === 'resolved' ? new Date().toISOString() : null;
    }
    issue.updatedAt = new Date().toISOString();
    await saveIssues(issues);
    await audit.record(req.user, 'issue.update', { target: issue.id, status: issue.status });
    await announce(issueNotice(issue));
    res.json({ ok: true, item: issue });
  });

  app.delete('/api/super/issues/:id', ...superOnly, async (req, res) => {
    const issues = await loadIssues();
    const issue = issues.find((item) => item.id === req.params.id);
    if (!issue) missing('Issue not found.');
    await saveIssues(issues.filter((item) => item.id !== issue.id));
    await audit.record(req.user, 'issue.delete', { target: issue.id });
    await announce({ ...issueNotice(issue), title: `Removed · ${issue.title}`, removed: true });
    res.json({ ok: true });
  });

  async function notificationItems() {
    const [issues, dash] = await Promise.all([loadIssues(), admin.dashboard('')]);
    const feeds = [];
    for (const role of ['super_admin', 'admin', 'clinic_manager', 'doctor', 'patient']) {
      const people = (await staff(role)).slice(0, 25);
      for (const person of people) {
        let rows = [];
        try {
          rows = await notifications.listFeed(person.uid, 8);
        } catch {
          rows = [];
        }
        const branch = person.branchId ? store.branch(person.branchId) : null;
        const about = role === 'patient' ? 'user' : role === 'super_admin' ? 'admin' : role;
        for (const row of rows) {
          feeds.push({
            id: `${person.uid}:${row.id}`,
            kind: 'account',
            title: row.title,
            body: row.body,
            at: row.createdAt,
            region: branch?.region || '',
            branchName: branch?.name || '',
            who: person.name || person.email || role,
            role,
            subjectType: about,
            subjectId: person.uid,
          });
        }
      }
    }
    const items = [
      ...issues.filter((issue) => issue.status !== 'resolved').map(issueNotice),
      ...dash.attention.filter((item) => liveBranches().some((branch) => branch.id === item.branchId)).map((item) => {
        const branch = store.branch(item.branchId);
        return {
          id: item.id,
          kind: 'operations',
          title: item.title,
          body: item.body,
          at: null,
          region: branch?.region || '',
          branchName: branch?.name || '',
          who: 'Branch operations',
          role: 'attention',
          subjectType: 'branch',
          subjectId: item.branchId,
        };
      }),
      ...pendingLeaves().map((item) => ({ ...item, at: null, who: item.subjectName, role: 'leave' })),
      ...feeds,
    ];
    items.sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
    return items.slice(0, 150);
  }

  app.get('/api/super/notifications', ...superOnly, async (_req, res) => {
    res.json({ ok: true, items: await notificationItems() });
  });

  app.get('/api/super/notifications/stream', ...superOnly, async (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();
    const send = (payload) => {
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    };
    send({ type: 'connected', at: new Date().toISOString() });
    try {
      send({ type: 'snapshot', items: await notificationItems() });
    } catch {
      send({ type: 'snapshot', items: [] });
    }
    let unsubscribe = () => {};
    try {
      if (typeof notifications.subscribeSuper === 'function') {
        unsubscribe = notifications.subscribeSuper((item) => {
          const card = item?.kind ? item : {
            id: item?.id,
            kind: item?.type === 'issue' ? 'issue' : 'account',
            title: item?.title,
            body: item?.body,
            at: item?.createdAt || item?.at || new Date().toISOString(),
            who: item?.who || '',
            role: item?.role || item?.type || '',
            region: item?.region || '',
            branchName: item?.branchName || '',
            subjectType: item?.subjectType || item?.meta?.subjectType || '',
            subjectId: item?.subjectId || item?.meta?.subjectId || item?.uid || '',
          };
          send({ type: 'notification', item: card });
        });
      }
    } catch {
      unsubscribe = () => {};
    }
    const heartbeat = setInterval(() => {
      res.write(': ping\n\n');
    }, 25000);
    req.on('close', () => {
      clearInterval(heartbeat);
      unsubscribe();
    });
  });

  app.get('/api/super/reports/:kind', ...superOnly, async (req, res) => {
    const kind = req.params.kind;
    const stamp = todayKey();
    if (kind === 'issues') {
      const columns = [
        { key: 'createdAt', label: 'Created' },
        { key: 'status', label: 'Status' },
        { key: 'priority', label: 'Priority' },
        { key: 'subjectType', label: 'About' },
        { key: 'subjectName', label: 'Name' },
        { key: 'region', label: 'Region' },
        { key: 'branchName', label: 'Branch' },
        { key: 'title', label: 'Title' },
        { key: 'body', label: 'Details' },
      ];
      const records = await loadIssues();
      const csv = toCsv(columns, records);
      return res.json({
        ok: true,
        filename: `erc-issues-${stamp}.csv`,
        csv,
        preview: { columns: columns.map((column) => column.label), rows: records.slice(0, 8).map((record) => columns.map((column) => record[column.key] || '')) },
      });
    }
    if (kind === 'operations') {
      const columns = [
        { key: 'name', label: 'Branch' },
        { key: 'region', label: 'Region' },
        { key: 'city', label: 'City' },
        { key: 'status', label: 'Status' },
        { key: 'today', label: 'Today' },
        { key: 'month', label: 'This month' },
        { key: 'pending', label: 'Pending' },
        { key: 'doctors', label: 'Doctors' },
        { key: 'managers', label: 'Managers' },
        { key: 'attention', label: 'Needs attention' },
        { key: 'openIssues', label: 'Open issues' },
      ];
      const [branches, issues] = await Promise.all([admin.listBranches(''), loadIssues()]);
      const records = branches.filter((branch) => !branch.seeded).map((branch) => ({
        name: branch.name,
        region: branch.region,
        city: branch.city,
        status: branch.status,
        today: branch.counts.today,
        month: branch.counts.month,
        pending: branch.counts.pending,
        doctors: branch.doctorCount,
        managers: branch.managerCount,
        attention: branch.needsAttention ? 'yes' : 'no',
        openIssues: forBranch(issues, branch.id).filter((issue) => issue.status === 'open').length,
      }));
      return res.json({
        ok: true,
        filename: `erc-operations-${stamp}.csv`,
        csv: toCsv(columns, records),
        preview: { columns: columns.map((column) => column.label), rows: records.slice(0, 8).map((record) => columns.map((column) => record[column.key] ?? '')) },
      });
    }
    missing('Report not found.');
  });

  app.get('/api/super/documents/:patientUid/:docId', ...superOnly, (req, _res, next) => { audit.record(req.user, 'super.read-document', { target: `${req.params.patientUid}/${req.params.docId}` }); next(); }, async (req, res) => {
    const doc = store.getDocument(req.params.patientUid, req.params.docId);
    if (!doc) missing('Document not found.');
    const data = await files.get('document', doc.id);
    if (!data) missing('Document file is no longer available.');
    res.json({ ok: true, name: doc.name, mimeType: doc.mimeType, data });
  });

  app.get('/api/super/access', ...superOnly, async (req, res) => {
    res.json({ ok: true, self: req.user.uid, items: await staff('super_admin') });
  });

  app.patch('/api/super/access/:uid', ...superOnly, async (req, res) => {
    if (typeof req.body?.disabled !== 'boolean') invalid('Say whether access is enabled or disabled.');
    if (typeof users.setDisabled !== 'function') throw new ApiError(503, 'UNAVAILABLE', 'Account access cannot be changed right now.');
    const people = await staff('super_admin');
    const target = people.find((item) => item.uid === req.params.uid);
    if (!target) missing('Super admin not found.');
    if (req.body.disabled && target.uid === req.user.uid) invalid('You cannot disable your own access.');
    const active = people.filter((item) => !item.disabled);
    if (req.body.disabled && !target.disabled && active.length <= 1) {
      invalid('This is the only active super admin. Create another with the staff command before disabling this one.');
    }
    await users.setDisabled(target.uid, req.body.disabled);
    await audit.record(req.user, req.body.disabled ? 'super.disable' : 'super.enable', { target: target.email });
    const next = (await staff('super_admin')).find((item) => item.uid === target.uid) || { ...target, disabled: req.body.disabled };
    res.json({ ok: true, item: next });
  });

  app.post('/api/super/access/:uid/password-link', ...superOnly, async (req, res) => {
    const target = (await staff('super_admin')).find((item) => item.uid === req.params.uid);
    if (!target) missing('Super admin not found.');
    const emailed = await sendSetupLink(target.email, target.name || 'Super admin', 'super admin');
    await audit.record(req.user, 'super.password-link', { target: target.email });
    res.json({ ok: true, emailed });
  });

  async function findPerson(uid) {
    for (const role of STAFF_ROLES) {
      const hit = (await staff(role)).find((item) => item.uid === uid);
      if (hit) return { ...hit, role };
    }
    return null;
  }

  function selectableBranches() {
    return store.branches()
      .filter((branch) => branch.status !== 'inactive')
      .map((branch) => ({
        id: branch.id,
        name: branch.name,
        city: branch.city || '',
        region: branch.region || '',
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  function activeBranch(branchId) {
    const branch = store.branch(branchId);
    if (!branch || branch.status === 'inactive') invalid('Choose an active branch.');
    return branch;
  }

  async function assertCanRemoveManager(person) {
    if (person.role !== 'clinic_manager' || !person.branchId || person.disabled) return;
    const others = (await staff('clinic_manager')).filter(
      (item) => item.uid !== person.uid && item.branchId === person.branchId && !item.disabled,
    );
    const open = typeof store.openAppointments === 'function' ? store.openAppointments(person.branchId).length : 0;
    if (!others.length && open) {
      invalid(`This is the only manager of a branch with ${open} open appointment(s). Add another manager first.`);
    }
  }

  async function assertCanRemoveSuper(person, actorUid) {
    if (person.role !== 'super_admin') return;
    if (person.uid === actorUid) invalid('You cannot remove your own access.');
    const active = (await staff('super_admin')).filter((item) => !item.disabled);
    if (!person.disabled && active.length <= 1) {
      invalid('This is the only active super admin. Invite another before removing this one.');
    }
  }

  function staffError(error) {
    if (error?.code === 'EMAIL_EXISTS' || error?.code === 'EMAIL_IN_USE') invalid('An account with this email already exists.');
    if (error?.code === 'DOCTOR_HAS_APPOINTMENTS') invalid(error.message);
    throw error;
  }

  app.get('/api/super/people', ...superOnly, async (req, res) => {
    const grouped = await Promise.all(STAFF_ROLES.map(async (role) => {
      const rows = await staff(role);
      return rows.map((person) => {
        const branch = person.branchId ? store.branch(person.branchId) : null;
        const doctor = person.doctorId ? store.allDoctors().find((item) => item.id === person.doctorId) : null;
        return {
          ...person,
          role,
          branchName: branch?.name || '',
          region: branch?.region || '',
          specialty: doctor?.specialty || '',
        };
      });
    }));
    res.json({
      ok: true,
      self: req.user.uid,
      roles: STAFF_ROLES,
      branches: selectableBranches(),
      items: grouped.flat(),
    });
  });

  app.post('/api/super/people', ...superOnly, async (req, res) => {
    const role = text(req.body?.role, 40).toLowerCase();
    const email = text(req.body?.email, 160).toLowerCase();
    const name = text(req.body?.name, 120);
    if (role === 'super_admin') {
      throw new ApiError(403, 'SUPER_ADMIN_CLI_ONLY', 'Super admin accounts can only be created from the command line (npm run create-staff).');
    }
    if (!STAFF_ROLES.includes(role)) invalid('Choose a role.');
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || name.length < 2) invalid('Enter the name and a valid email.');
    const needsBranch = role === 'clinic_manager' || role === 'doctor';
    const branch = needsBranch ? activeBranch(text(req.body?.branchId, 80)) : null;
    let created;
    try {
      if (role === 'super_admin') {
        if (typeof users.createSuper !== 'function') throw new ApiError(503, 'UNAVAILABLE', 'Invitations are not available right now.');
        created = await users.createSuper({ email, name });
      } else if (role === 'admin') {
        if (typeof users.createAdmin !== 'function') throw new ApiError(503, 'UNAVAILABLE', 'Invitations are not available right now.');
        created = await users.createAdmin({ email, name });
      } else if (role === 'clinic_manager') {
        if (typeof users.createManager !== 'function') throw new ApiError(503, 'UNAVAILABLE', 'Invitations are not available right now.');
        created = await users.createManager({ email, name, branchId: branch.id, region: branch.region });
        store.rememberManager?.(created.uid, branch.id);
      } else {
        if (typeof users.createDoctor !== 'function') throw new ApiError(503, 'UNAVAILABLE', 'Invitations are not available right now.');
        const specialty = text(req.body?.specialty, 80);
        if (specialty.length < 2) invalid('Enter the doctor specialty.');
        const doctor = store.saveDoctor(branch.id, {
          name,
          specialty,
          department: specialty,
          contact: { email, phone: '' },
        });
        try {
          created = await users.createDoctor({ email, name, doctorId: doctor.id, branchId: branch.id, region: branch.region });
          store.setDoctorLogin(doctor.id, { email, disabled: false });
        } catch (error) {
          try { store.deactivateDoctor(branch.id, doctor.id); } catch { /* the new profile has no bookings */ }
          throw error;
        }
      }
    } catch (error) {
      staffError(error);
    }
    if (typeof store.flush === 'function') await store.flush();
    const emailed = await sendSetupLink(email, name, ROLE_WORD[role]);
    await audit.record(req.user, 'people.invite', { target: email, role });
    await announce({
      id: `invite-${created.uid}`,
      kind: 'account',
      title: `Invitation sent · ${name}`,
      body: `${ROLE_WORD[role]} · ${email}`,
      at: new Date().toISOString(),
      who: name,
      role,
      region: branch?.region || '',
      branchName: branch?.name || '',
      subjectType: role === 'super_admin' ? 'admin' : role,
      subjectId: created.uid,
    });
    res.status(201).json({ ok: true, item: { ...created, role, branchName: branch?.name || '' }, emailed });
  });

  app.patch('/api/super/people/:uid', ...superOnly, async (req, res) => {
    const person = await findPerson(req.params.uid);
    if (!person) missing('Account not found.');
    if (req.body?.name !== undefined) {
      const name = text(req.body.name, 120);
      if (name.length < 2) invalid('Enter a name.');
      if (typeof users.setName !== 'function') throw new ApiError(503, 'UNAVAILABLE', 'Names cannot be changed right now.');
      await users.setName(person.uid, name);
      if (person.role === 'doctor' && person.doctorId) {
        const doctor = store.allDoctors().find((item) => item.id === person.doctorId);
        if (doctor) {
          store.saveDoctor(doctor.branchId, {
            name,
            specialty: doctor.specialty,
            department: doctor.department,
            contact: doctor.contact,
          }, doctor.id);
        }
      }
      person.name = name;
    }
    if (req.body?.branchId && person.role === 'clinic_manager') {
      const branch = activeBranch(text(req.body.branchId, 80));
      if (branch.id !== person.branchId) {
        if (typeof users.setManagerBranch !== 'function') throw new ApiError(503, 'UNAVAILABLE', 'The branch cannot be changed right now.');
        await assertCanRemoveManager(person);
        await users.setManagerBranch(person.uid, branch.id, branch.region);
        store.rememberManager?.(person.uid, branch.id);
        person.branchId = branch.id;
      }
    }
    if (typeof req.body?.disabled === 'boolean') {
      if (typeof users.setDisabled !== 'function') throw new ApiError(503, 'UNAVAILABLE', 'Account access cannot be changed right now.');
      if (req.body.disabled) {
        await assertCanRemoveSuper(person, req.user.uid);
        await assertCanRemoveManager(person);
      }
      await users.setDisabled(person.uid, req.body.disabled);
      if (person.role === 'doctor' && person.doctorId) {
        store.setDoctorLogin(person.doctorId, { disabled: req.body.disabled });
      }
      person.disabled = req.body.disabled;
    }
    if (typeof store.flush === 'function') await store.flush();
    await audit.record(req.user, 'people.update', { target: person.email, role: person.role });
    const next = await findPerson(person.uid);
    res.json({ ok: true, item: next || person });
  });

  app.delete('/api/super/people/:uid', ...superOnly, async (req, res) => {
    const person = await findPerson(req.params.uid);
    if (!person) missing('Account not found.');
    if (typeof users.deleteUser !== 'function') throw new ApiError(503, 'UNAVAILABLE', 'Accounts cannot be deleted right now.');
    await assertCanRemoveSuper(person, req.user.uid);
    await assertCanRemoveManager(person);
    if (person.role === 'doctor' && person.doctorId && person.branchId) {
      try {
        store.deactivateDoctor(person.branchId, person.doctorId);
      } catch (error) {
        staffError(error);
      }
    }
    await users.deleteUser(person.uid);
    if (typeof notifications.eraseUser === 'function') {
      try { await notifications.eraseUser(person.uid); } catch { /* the account is already gone */ }
    }
    if (typeof store.flush === 'function') await store.flush();
    await audit.record(req.user, 'people.delete', { target: person.email, role: person.role });
    await announce({
      id: `gone-${person.uid}`,
      kind: 'account',
      title: `Account removed · ${person.name || person.email}`,
      body: ROLE_WORD[person.role] || person.role,
      at: new Date().toISOString(),
      who: person.name || person.email,
      role: person.role,
      subjectType: person.role === 'super_admin' ? 'admin' : person.role,
      subjectId: '',
    });
    res.json({ ok: true });
  });

  app.post('/api/super/people/:uid/password-link', ...superOnly, async (req, res) => {
    const person = await findPerson(req.params.uid);
    if (!person) missing('Account not found.');
    const emailed = await sendSetupLink(person.email, person.name || 'there', ROLE_WORD[person.role] || 'staff');
    await audit.record(req.user, 'people.password-link', { target: person.email, role: person.role });
    res.json({ ok: true, emailed });
  });
}

module.exports = { registerSuperConsole, ISSUES_KEY };
