/**
 * Head-office admin views, computed from the same records patients, doctors and
 * managers use. The admin sees operations, never medical information.
 */
const { DEPARTMENTS } = require('./departments');

const STALE_HOURS = 24;

const dateKey = (date) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
const todayKey = () => dateKey(new Date());

const invalid = (message) => Object.assign(new Error(message), { code: 'INVALID_INPUT' });

function createAdminService({ store, users }) {
  const regionKeys = () => store.regions.map((r) => r.key);
  const inRegion = (region) => (branch) => !region || branch.region === region;
  const listStaff = async () => (typeof users.listStaff === 'function' ? users.listStaff('clinic_manager') : []);

  function publicAppointment(item) {
    const branch = store.branch(item.branchId);
    const region = store.regions.find((r) => r.key === branch?.region) || store.regions[0];
    const price = Math.round(Number(item.basePrice || 0) * region.factor);
    const doctor = store.allDoctors().find((d) => d.id === item.doctorId);
    return {
      id: item.id,
      doctorPhoto: doctor?.photo || null,
      doctorSpecialty: doctor?.specialty || '',
      requestId: item.requestId,
      patientName: item.patientName,
      treatment: item.treatment,
      department: item.department,
      duration: item.duration,
      doctorName: item.doctorName,
      branchId: item.branchId,
      branchName: branch?.name || 'Unknown branch',
      region: branch?.region || '',
      date: item.date,
      dateLabel: item.dateLabel,
      time: item.time,
      status: item.status,
      priceLabel: `${region.currency} ${price.toLocaleString('en-US')}`,
      createdAt: item.createdAt,
      cancelReason: item.cancelReason || '',
    };
  }

  const appointments = ({ region, branchId } = {}) =>
    store
      .allAppointments()
      .map(publicAppointment)
      .filter((a) => (!region || a.region === region) && (!branchId || a.branchId === store.branchKey(branchId)));

  function counts(list) {
    const today = todayKey();
    const month = today.slice(0, 7);
    const now = new Date();
    const yesterday = dateKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1));
    const lastMonth = dateKey(new Date(now.getFullYear(), now.getMonth() - 1, 1)).slice(0, 7);
    return {
      yesterday: list.filter((a) => a.date === yesterday && a.status !== 'canceled').length,
      lastMonth: list.filter((a) => a.date.startsWith(lastMonth) && a.status !== 'canceled').length,
      today: list.filter((a) => a.date === today && a.status !== 'canceled').length,
      pending: list.filter((a) => a.status === 'pending' && a.date >= today).length,
      upcoming: list.filter((a) => a.status === 'upcoming' && a.date >= today).length,
      month: list.filter((a) => a.date.startsWith(month) && a.status !== 'canceled').length,
      completed: list.filter((a) => a.status === 'completed').length,
      canceled: list.filter((a) => a.status === 'canceled').length,
    };
  }

  /** Monthly session targets against this month's non-cancelled bookings. */
  function quotaProgress(branchId, list) {
    const month = todayKey().slice(0, 7);
    const mine = list.filter((a) => a.branchId === branchId && a.date.startsWith(month) && a.status !== 'canceled');
    return store
      .quotas()
      .filter((q) => q.branchId === branchId)
      .map((q) => {
        const treatment = store.branchTreatments(branchId).find((t) => t.id === q.treatmentId);
        const sessions = treatment ? mine.filter((a) => a.treatment === treatment.name).length : 0;
        return { treatmentId: q.treatmentId, name: treatment?.name || 'Removed treatment', target: q.target, sessions };
      });
  }

  function branchSummary(branch, list, staff) {
    const mine = list.filter((a) => a.branchId === branch.id);
    const doctors = store.branchDoctors(branch.id);
    const managers = staff.filter((m) => m.branchId === branch.id && !m.disabled);
    const quotas = quotaProgress(branch.id, list);
    const target = quotas.reduce((sum, q) => sum + q.target, 0);
    const reached = quotas.reduce((sum, q) => sum + q.sessions, 0);
    return {
      id: branch.id,
      name: branch.name,
      city: branch.city,
      region: branch.region,
      address: branch.address,
      phone: branch.phone || '',
      email: branch.email || '',
      status: branch.status,
      counts: counts(mine),
      doctorCount: doctors.length,
      managerCount: managers.length,
      quotaPercent: target ? Math.min(100, Math.round((reached / target) * 100)) : null,
      seeded: Boolean(branch.seeded),
      timeZone: store.branchZone(branch.id) || '',
    };
  }

  async function listBranches(region) {
    const staff = await listStaff();
    const list = appointments();
    const summaries = store
      .branches()
      .filter(inRegion(region))
      .map((b) => branchSummary(b, list, staff));
    const flagged = new Set(attention(summaries, list).map((item) => item.branchId));
    return summaries
      .map((b) => ({ ...b, needsAttention: flagged.has(b.id) }))
      .sort((a, b) => b.counts.month - a.counts.month || a.name.localeCompare(b.name));
  }

  async function getBranch(id) {
    const branch = store.branch(id);
    if (!branch) return null;
    const staff = await listStaff();
    const list = appointments();
    const summary = branchSummary(branch, list, staff);
    return {
      ...summary,
      attention: attention([summary], list),
      doctors: store.branchDoctors(branch.id).map((d) => ({
        id: d.id,
        name: d.name,
        specialty: d.specialty,
        photo: d.photo || null,
        hasLogin: store.doctorHasLogin(d.id),
      })),
      managers: staff.filter((m) => m.branchId === branch.id),
      quotas: quotaProgress(branch.id, list),
      treatments: store.branchTreatments(branch.id).map((t) => ({ id: t.id, name: t.name })),
    };
  }

  /** Things a head-office admin should act on, derived from real records. */
  function attention(branches, list) {
    const items = [];
    const cutoff = Date.now() - STALE_HOURS * 3600 * 1000;
    const today = todayKey();
    for (const branch of branches) {
      if (branch.status === 'inactive') continue;
      const waiting = list.filter(
        (a) => a.branchId === branch.id && a.status === 'pending' && a.date >= today && Date.parse(a.createdAt) < cutoff
      );
      const add = (type, title, body) =>
        items.push({ id: `${type}-${branch.id}`, type, branchId: branch.id, title, body: `${branch.name}: ${body}` });
      if (waiting.length) {
        add('waiting', 'Bookings waiting over a day', `${waiting.length} request(s) not yet confirmed.`);
      }
      const hasWork = branch.doctorCount > 0 || branch.counts.pending + branch.counts.upcoming > 0;
      if (hasWork && !branch.managerCount) add('no-manager', 'No clinic manager', 'nobody is managing this branch.');
      if (branch.managerCount && !branch.doctorCount) add('no-doctors', 'No doctors', 'patients cannot book here.');
    }
    return items;
  }

  async function dashboard(region) {
    const branches = await listBranches(region);
    const list = appointments({ region });
    return {
      regions: regionKeys(),
      stats: counts(list),
      attention: attention(branches, list),
      leaderboard: branches.filter((b) => b.status !== 'inactive'),
    };
  }

  /** Chart series and a recent-activity feed for the web dashboard (no medical data). */
  function analytics(region) {
    const list = appointments({ region });
    const live = list.filter((a) => a.status !== 'canceled');
    const now = new Date();
    const day = (offset) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset);
    // The current week, Monday to Sunday, so upcoming bookings show too.
    const names = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const sinceMonday = (now.getDay() + 6) % 7;
    const daily = [];
    for (let i = 0; i < 7; i += 1) {
      const d = day(i - sinceMonday);
      daily.push({ label: names[d.getDay()], date: dateKey(d), count: live.filter((a) => a.date === dateKey(d)).length });
    }
    const weekly = [];
    for (let i = 7; i >= 0; i -= 1) {
      const from = dateKey(day(-(i * 7 + 6)));
      const to = dateKey(day(-(i * 7)));
      weekly.push({ label: `W${8 - i}`, date: to, count: live.filter((a) => a.date >= from && a.date <= to).length });
    }
    const monthly = [];
    for (let i = 5; i >= 0; i -= 1) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const key = dateKey(d).slice(0, 7);
      const label = d.toLocaleString('en-US', { month: 'short' });
      monthly.push({ label, date: key, count: live.filter((a) => a.date.startsWith(key)).length });
    }
    const today = todayKey();
    const todays = list.filter((a) => a.date === today);
    const recent = [...list]
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .slice(0, 8)
      .map((a) => ({
        id: a.id,
        at: a.createdAt,
        status: a.status,
        text: `${a.patientName} booked ${a.treatment} at ${a.branchName}`,
        branchName: a.branchName,
      }));
    return {
      today: {
        total: todays.length,
        completed: todays.filter((a) => a.status === 'completed').length,
        canceled: todays.filter((a) => a.status === 'canceled').length,
        upcoming: todays.filter((a) => a.status === 'upcoming' || a.status === 'pending').length,
      },
      series: { daily, weekly, monthly },
      recent,
    };
  }

  // ── Input validation ──
  function branchInput(body, current) {
    const value = (key) => String(body[key] !== undefined ? body[key] : current?.[key] || '').trim().slice(0, 200);
    const input = {
      name: value('name'),
      city: value('city'),
      region: value('region'),
      address: value('address'),
      phone: value('phone'),
      email: value('email'),
    };
    if (!input.name || !input.city || !input.address) throw invalid('Name, city and address are required.');
    if (!regionKeys().includes(input.region)) throw invalid('Choose a region.');
    // Optional: the clinic's own time zone (for example Asia/Dubai). Empty = use the region's default.
    input.timeZone = value('timeZone');
    if (input.timeZone && !store.isValidZone(input.timeZone)) throw invalid('Enter a valid time zone such as Asia/Dubai.');
    input.shortAddress = input.address;
    return input;
  }

  function treatmentInput(body, current) {
    const value = (key) => (body[key] !== undefined ? body[key] : current?.[key]);
    const input = {
      name: String(value('name') || '').trim().slice(0, 120),
      department: String(value('department') || '').trim(),
      description: String(value('description') || '').trim().slice(0, 600),
      durationMin: Math.round(Number(value('durationMin'))),
      sessions: Math.round(Number(value('sessions'))),
      price: Number(value('price')),
    };
    if (!input.name) throw invalid('Treatment name is required.');
    if (!DEPARTMENTS.includes(input.department)) throw invalid('Choose a department.');
    if (!(input.durationMin > 0 && input.durationMin <= 600)) throw invalid('Enter a duration in minutes.');
    if (!(input.sessions >= 1 && input.sessions <= 60)) throw invalid('Enter the number of sessions.');
    if (!(input.price >= 0 && Number.isFinite(input.price))) throw invalid('Enter a valid price in AED.');
    return input;
  }

  const treatments = () => ({
    departments: DEPARTMENTS,
    currency: 'AED',
    items: store.baseTreatments().filter((t) => t.status !== 'retired'),
  });

  return { dashboard, analytics, appointments, listBranches, getBranch, listStaff, branchInput, treatmentInput, treatments, invalid };
}

module.exports = { createAdminService };
