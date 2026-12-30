const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const { createPasswordReset, ResetError } = require('./passwordReset');
const { createNotifications, ALERT_KEYS } = require('./notifications');
const { createStaffRequests } = require('./staffRequests');
const { createAdminService } = require('./adminService');
const { createPatientPortalStore } = require('./patientPortalStore');
const { createManagerService } = require('./managerService');
const { createRedisStorage } = require('./storage/redisStorage');
const { createRedisFileStore } = require('./storage/fileStore');
const { registerDoctorLogins } = require('./doctorLogins');
const { createAudit, registerPlatform } = require('./platform');
const { registerSuperConsole } = require('./superConsole');
const { registerAccountDeletion } = require('./accountDeletion');

class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function createApp({
  redis,
  mailer,
  users,
  config,
  storage = createRedisStorage(redis),
  files = createRedisFileStore(redis),
}) {
  const app = express();
  const corsOrigins = config.corsOrigins || ['*'];
  app.disable('x-powered-by');
  // Security headers. Pictures are shown by the web portal, which lives on another address.
  app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
  app.set('trust proxy', config.trustProxy);
  app.use(
    cors({
      origin(origin, callback) {
        if (!origin || corsOrigins.includes('*') || corsOrigins.includes(origin)) {
          callback(null, true);
          return;
        }
        callback(new ApiError(403, 'CORS_FORBIDDEN', 'Origin is not allowed.'));
      },
    })
  );
  // Document uploads arrive as base64 JSON, so that one route accepts a larger body.
  const smallJson = express.json({ limit: '32kb' });
  const uploadJson = express.json({ limit: '8mb' });
  app.use((req, res, next) =>
    req.method === 'POST' && (req.path === '/api/patient/documents' || req.path === '/api/images')
      ? uploadJson(req, res, next)
      : smallJson(req, res, next)
  );

  // No free-text field in an ordinary request needs more than 2000 characters.
  const MAX_TEXT = 2000;
  const tooLong = (value, depth = 0) =>
    typeof value === 'string'
      ? value.length > MAX_TEXT
      : depth < 4 && value && typeof value === 'object' && Object.values(value).some((item) => tooLong(item, depth + 1));
  app.use((req, _res, next) => {
    const upload = req.path === '/api/patient/documents' || req.path === '/api/images';
    if (!upload && tooLong(req.body)) {
      return next(new ApiError(400, 'FIELD_TOO_LONG', 'One of the fields is too long.'));
    }
    next();
  });

  // Optional paging for every list: GET ...?limit=50&cursor=<nextCursor>. Without
  // "limit" the answer is unchanged, so existing apps keep working.
  app.use('/api', (req, res, next) => {
    if (req.method !== 'GET' || req.query?.limit === undefined) return next();
    const limit = Number.parseInt(String(req.query.limit), 10);
    const cursorText = req.query.cursor === undefined ? '0' : Buffer.from(String(req.query.cursor), 'base64url').toString('utf8');
    const offset = /^\d{1,9}$/.test(cursorText) ? Number(cursorText) : -1;
    if (!Number.isInteger(limit) || limit < 1 || limit > 200 || !Number.isInteger(offset) || offset < 0) {
      return next(new ApiError(400, 'INVALID_PAGE', 'limit must be 1-200 and cursor must come from a previous answer.'));
    }
    const send = res.json.bind(res);
    res.json = (body) => {
      if (body && Array.isArray(body.items)) {
        const page = body.items.slice(offset, offset + limit);
        const more = offset + limit < body.items.length;
        return send({
          ...body,
          items: page,
          total: body.items.length,
          nextCursor: more ? Buffer.from(String(offset + limit)).toString('base64url') : null,
        });
      }
      return send(body);
    };
    next();
  });

  /** True while this key is under its limit (fixed window); fails open if Redis errors. */
  async function limitedBy(key, max, windowSeconds) {
    try {
      const k = `rl:${key}`;
      const count = await redis.incr(k);
      if (count === 1) await redis.expire(k, windowSeconds);
      return count <= max;
    } catch {
      return true;
    }
  }

  function sendVerificationEmail(email, name) {
    if (typeof users.emailVerificationLink !== 'function') return;
    users
      .emailVerificationLink(email)
      .then((link) =>
        mailer.sendMail({
          to: email,
          subject: 'Confirm your Enfield Royal Clinics email',
          text: `Hello ${name || ''},\n\nConfirm your email address here:\n${link}\n\nIf you did not create this account, you can ignore this email.\n\nEnfield Royal Clinics`,
        })
      )
      .catch((error) => console.error(`[mail] verification link not sent: ${error.message}`));
  }

  const reset = createPasswordReset({
    redis,
    mailer,
    users,
    secret: config.otpSecret,
    settings: config.reset,
  });
  const notifications = createNotifications({
    redis,
    mailer,
    resolveUserEmail: async (uid) => {
      try {
        if (typeof users.getUserEmail === 'function') {
          return users.getUserEmail(uid);
        }
        if (typeof users.getUser === 'function') {
          const record = await users.getUser(uid);
          return record?.email || null;
        }
      } catch {
        return null;
      }
      return null;
    },
  });
  const patientPortal = createPatientPortalStore({ storage });
  const staff = createStaffRequests({ getBranch: (id) => patientPortal.branch(id) });
  const ready = patientPortal.ready.then(() => {
    patientPortal
      .allScheduleRequests()
      .reverse()
      .forEach((saved) => staff.restoreDoctorScheduleRequest(saved));
  });
  const DOCUMENT_TYPES = new Set(['application/pdf', 'image/jpeg', 'image/png', 'image/webp']);
  const MAX_DOCUMENT_BYTES = 5 * 1024 * 1024;

  const clientIp = (req) => req.ip || req.socket.remoteAddress || 'unknown';

  const getPatientProfile = (uid) => storage.getProfile(uid);

  async function savePatientProfile(uid, profile) {
    const existing = (await getPatientProfile(uid)) || {};
    const updated = { ...existing, ...profile };
    await storage.saveProfile(uid, updated);
    return updated;
  }

  async function requireUser(req, _res, next) {
    try {
      const header = req.get('authorization') || '';
      const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
      if (!token) {
        throw new ApiError(401, 'UNAUTHORIZED', 'Sign in required.');
      }

      req.user = await users.verifyIdToken(token);
      if (config.requireMfa && (req.user.role === 'admin' || req.user.role === 'super_admin') && !req.user.mfa) {
        throw new ApiError(403, 'MFA_REQUIRED', 'Two-step sign-in is required for this account. Add a second factor and sign in again.');
      }
      next();
    } catch (error) {
      if (error instanceof ApiError) return next(error);
      next(new ApiError(401, 'UNAUTHORIZED', 'Sign in required.'));
    }
  }

  function requireRole(...roles) {
    return (req, _res, next) => {
      if (!roles.includes(req.user?.role)) {
        return next(new ApiError(403, 'FORBIDDEN', 'You do not have permission to access this resource.'));
      }
      next();
    };
  }

  function requireManager(req, _res, next) {
    if (req.user?.role !== 'clinic_manager' || !req.user.branchId) {
      return next(
        new ApiError(403, 'MANAGER_SCOPE_REQUIRED', 'A clinic manager account with an assigned clinic is required.')
      );
    }
    next();
  }

  app.get('/health', async (_req, res) => {
    try {
      await redis.ping();
      res.json({ ok: true });
    } catch {
      res.status(503).json({ ok: false });
    }
  });

  app.post('/api/auth/password-reset/request', async (req, res) => {
    const result = await reset.requestCode({ email: req.body?.email, ip: clientIp(req) });
    res.json({
      ok: true,
      message: 'If an account exists for this email, a verification code has been sent.',
      ...result,
    });
  });

  app.post('/api/auth/password-reset/verify', async (req, res) => {
    const result = await reset.verifyCode({
      email: req.body?.email,
      code: req.body?.code,
      ip: clientIp(req),
    });
    res.json({ ok: true, ...result });
  });

  app.post('/api/auth/password-reset/confirm', async (req, res) => {
    await reset.confirmReset({ resetToken: req.body?.resetToken, password: req.body?.password });
    res.json({ ok: true, message: 'Your password has been updated.' });
  });

  /** Fixed-window limit per client address, so public endpoints cannot be hammered. */
  function limitBy(who, name, max, windowSeconds = 3600) {
    return async (req, _res, next) => {
      let count;
      let ttl;
      try {
        const key = `rl:${name}:${who === 'user' && req.user?.uid ? req.user.uid : clientIp(req)}`;
        [[, count], [, ttl]] = await redis.multi().incr(key).ttl(key).exec();
        if (ttl < 0) await redis.expire(key, windowSeconds);
      } catch (error) {
        // A broken limiter must not lock everyone out of signing in.
        console.error(`[rate-limit] ${name}: ${error.message}`);
        return next();
      }
      if (count > max) {
        const retryAfterSeconds = ttl > 0 ? ttl : windowSeconds;
        return next(
          Object.assign(new ApiError(429, 'RATE_LIMITED', 'Too many attempts. Please try again later.'), {
            extra: { retryAfterSeconds },
          })
        );
      }
      next();
    };
  }

  const limitByIp = (name, max, windowSeconds) => limitBy('ip', name, max, windowSeconds);
  /** Per signed-in person: put it after requireUser. */
  const limitByUser = (name, max, windowSeconds) => limitBy('user', name, max, windowSeconds);

  /** Patient-only public signup. Never creates admin / manager / doctor accounts. */
  app.post('/api/auth/patient/signup', limitByIp('signup', 20), async (req, res) => {
    if (typeof users.createPatientAccount !== 'function') {
      throw new ApiError(503, 'SIGNUP_UNAVAILABLE', 'Patient signup is not available.');
    }
    const email = String(req.body?.email || '').trim();
    const password = String(req.body?.password || '');
    const fullName = String(req.body?.fullName || req.body?.name || '').trim();
    const confirmPassword = String(req.body?.confirmPassword || password);
    if (!email || !password || !fullName) {
      throw new ApiError(400, 'INVALID_SIGNUP', 'Full name, email, and password are required.');
    }
    if (password !== confirmPassword) {
      throw new ApiError(400, 'PASSWORD_MISMATCH', 'Passwords do not match.');
    }
    if (email.length > 254 || fullName.length > 120 || password.length > 128) {
      throw new ApiError(400, 'INVALID_SIGNUP', 'One of the fields is too long.');
    }
    try {
      const result = await users.createPatientAccount({ email, password, fullName });
      // Ask the person to confirm the address. Never blocks or fails the signup.
      sendVerificationEmail(result.email, result.name);
      res.status(201).json({ ok: true, ...result });
    } catch (error) {
      if (error?.code === 'INVALID_EMAIL' || error?.code === 'INVALID_NAME' || error?.code === 'WEAK_PASSWORD') {
        throw new ApiError(400, error.code, error.message);
      }
      if (error?.code === 'EMAIL_EXISTS' || error?.code === 'EMAIL_STAFF') {
        throw new ApiError(409, error.code, error.message);
      }
      if (error?.code === 'auth/email-already-exists') {
        throw new ApiError(409, 'EMAIL_EXISTS', 'An account with this email already exists. Sign in instead.');
      }
      throw error;
    }
  });

  /** First-time Google sign-in: make the new account a patient (existing roles are kept). */
  app.post('/api/auth/google/complete', limitByIp('google-complete', 60), requireUser, async (req, res) => {
    if (typeof users.ensurePatientRole !== 'function') {
      throw new ApiError(503, 'GOOGLE_UNAVAILABLE', 'Google sign-in is not available.');
    }
    try {
      const result = await users.ensurePatientRole(req.user.uid);
      res.json({ ok: true, ...result });
    } catch (error) {
      if (error?.code === 'EMAIL_STAFF') throw new ApiError(409, 'EMAIL_STAFF', error.message);
      throw error;
    }
  });

  /**
   * Accountability: records who opened or changed patient data. Fire and forget,
   * so a logging problem never blocks care. Put it after the role checks.
   */
  const trail = (action) => (req, _res, next) => {
    audit.record(req.user, action, {
      target: String(req.params?.id || req.params?.uid || ''),
      branchId: req.user?.branchId || '',
    });
    next();
  };

  app.get('/api/me', requireUser, limitByUser('me', 600), async (req, res) => {
    // One "sign-in" entry per staff member per 12 hours.
    if (req.user.role !== 'patient' && (await limitedBy(`signin:${req.user.uid}`, 1, 12 * 3600))) {
      audit.record(req.user, 'signin', {});
    }
    const profile =
      req.user.role === 'patient' ? await getPatientProfile(req.user.uid) : null;
    const doctor =
      req.user.role === 'doctor'
        ? patientPortal.findDoctor({ doctorId: req.user.doctorId, email: req.user.email })
        : null;
    const branchId = req.user.branchId || req.user.clinicId || null;
    const branch = branchId ? patientPortal.branch(branchId) : null;
    const region =
      req.user.region ||
      profile?.region ||
      branch?.region ||
      branch?.city ||
      null;
    res.json({
      ok: true,
      user: {
        ...req.user,
        ...(profile || {}),
        ...(doctor ? { name: doctor.name, specialty: doctor.specialty, doctorId: doctor.id } : {}),
        role: req.user.role,
        branchId,
        clinicId: req.user.clinicId || branchId,
        region,
        branch: branch
          ? {
              id: branch.id,
              name: branch.name,
              city: branch.city,
              region: branch.region,
            }
          : null,
      },
    });
  });

  app.get('/api/notifications/preferences', requireUser, async (req, res) => {
    const preferences = await notifications.getPreferences(req.user.uid);
    res.json({ ok: true, preferences, defaults: notifications.defaults });
  });

  app.put('/api/notifications/preferences', requireUser, async (req, res) => {
    const preferences = await notifications.savePreferences(req.user.uid, req.body || {});
    res.json({ ok: true, preferences });
  });

  app.post('/api/notifications/preferences/reset', requireUser, async (req, res) => {
    const preferences = await notifications.resetPreferences(req.user.uid);
    res.json({ ok: true, preferences });
  });

  app.get('/api/notifications/feed', requireUser, async (req, res) => {
    const items = await notifications.listFeed(req.user.uid);
    res.json({ ok: true, items });
  });

  // Patient portal. Patient identity always comes from the verified token;
  // callers cannot read or change another patient's appointments/documents.
  app.use(['/api/patient', '/api/doctor', '/api/manager', '/api/admin', '/api/me'], (_req, _res, next) => {
    ready.then(() => next(), next);
  });

  // ── Doctor and treatment photos ──
  // Uploaded by staff, readable by anyone holding the random id (catalog pictures).
  const MAX_IMAGE_BYTES = 3 * 1024 * 1024;

  /** Trust the file's own bytes rather than the declared type. */
  function imageType(buffer) {
    if (buffer.length > 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
    if (buffer.slice(0, 8).toString('hex') === '89504e470d0a1a0a') return 'image/png';
    if (buffer.slice(0, 4).toString() === 'RIFF' && buffer.slice(8, 12).toString() === 'WEBP') return 'image/webp';
    return null;
  }

  app.post('/api/images', requireUser, limitByUser('image-upload', 40), requireRole('clinic_manager', 'admin'), async (req, res) => {
    const data = String(req.body?.data || '').replace(/^data:[^,]*,/, '');
    const buffer = Buffer.from(data, 'base64');
    if (!imageType(buffer)) throw new ApiError(400, 'INVALID_IMAGE', 'Upload a JPG, PNG or WebP picture.');
    if (buffer.length > MAX_IMAGE_BYTES) throw new ApiError(400, 'IMAGE_TOO_LARGE', 'Pictures can be up to 3 MB.');
    const id = require('node:crypto').randomUUID();
    await files.put('image', id, buffer.toString('base64'), imageType(buffer));
    res.status(201).json({ ok: true, url: `/api/images/${id}` });
  });

  app.get('/api/images/:id', async (req, res) => {
    const data = /^[0-9a-f-]{36}$/.test(req.params.id) ? await files.get('image', req.params.id) : null;
    if (!data) throw new ApiError(404, 'NOT_FOUND', 'Picture not found.');
    const buffer = Buffer.from(data, 'base64');
    res.set('Content-Type', imageType(buffer) || 'application/octet-stream');
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Cache-Control', 'public, max-age=31536000, immutable');
    res.send(buffer);
  });

  // ── Doctor portal ──────────────────────────────────────────────────────────
  /** The signed-in doctor's own record; every doctor route is scoped to it. */
  function requireDoctor(req, _res, next) {
    const doctor = patientPortal.findDoctor({ doctorId: req.user.doctorId, email: req.user.email });
    if (!doctor) {
      return next(
        new ApiError(403, 'DOCTOR_PROFILE_MISSING', 'This account is not linked to a doctor profile yet.')
      );
    }
    req.doctor = doctor;
    patientPortal.rememberDoctorUid(doctor.id, req.user.uid);
    next();
  }
  const doctorOnly = [requireUser, requireRole('doctor'), requireDoctor];

  async function notifyUser(uid, title, body, meta = {}) {
    if (!uid) return;
    await notifications
      .publishEvent({ uid, type: 'bookingUpdates', title, body, meta, force: true })
      .catch(() => {});
  }

  async function notifyManagers(doctorId, title, body, meta = {}) {
    const doctor = patientPortal.doctorRecord(doctorId);
    if (!doctor) return;
    await Promise.all(
      patientPortal
        .managerUidsFor(doctor.branchId)
        .map((uid) => notifyUser(uid, title, body, { ...meta, open: 'ManagerAppointment' }))
    );
  }

  async function notifyDoctor(doctorId, title, body, meta = {}) {
    let uid = patientPortal.getDoctorUid(doctorId);
    const doctor = patientPortal.findDoctor({ doctorId });
    if (!uid && doctor?.email && typeof users.findByEmail === 'function') {
      uid = (await users.findByEmail(doctor.email).catch(() => null))?.uid || null;
    }
    await notifyUser(uid, title, body, meta);
  }

  /** Contact details a doctor is allowed to see for their own patient. */
  async function patientContact(uid, fallbackName) {
    const profile = (await getPatientProfile(uid).catch(() => null)) || {};
    let email = '';
    if (typeof users.getUserEmail === 'function') {
      email = (await users.getUserEmail(uid).catch(() => '')) || '';
    }
    return {
      uid,
      name: profile.name || fallbackName || 'Patient',
      phone: profile.phone || '',
      gender: profile.gender || '',
      region: profile.region || '',
      email,
    };
  }

  const DOCTOR_ERRORS = new Set(['INVALID_STATUS', 'SLOT_UNAVAILABLE', 'INVALID_ACTION']);

  app.get('/api/doctor/me', ...doctorOnly, (req, res) => {
    const { id, name, specialty, department } = req.doctor;
    const branchId = req.user.branchId || 'br-dubai';
    const branch = patientPortal.branch(branchId);
    res.json({
      ok: true,
      doctor: { id, name, specialty, department, email: req.user.email, branchId, branchName: branch?.name || '' },
    });
  });

  app.get('/api/doctor/dashboard', ...doctorOnly, (req, res) => {
    res.json({ ok: true, ...patientPortal.doctorDashboard(req.doctor.id) });
  });

  app.get('/api/doctor/appointments', ...doctorOnly, (req, res) => {
    res.json({ ok: true, items: patientPortal.doctorAppointments(req.doctor.id) });
  });

  app.get('/api/doctor/appointments/:id', ...doctorOnly, trail('doctor.read-appointment'), async (req, res) => {
    const detail = patientPortal.doctorAppointment(req.doctor.id, req.params.id);
    if (!detail) throw new ApiError(404, 'NOT_FOUND', 'Appointment not found.');
    const patient = await patientContact(detail.appointment.patientUid, detail.appointment.patientName);
    res.json({ ok: true, ...detail, patient });
  });

  app.patch('/api/doctor/appointments/:id', ...doctorOnly, async (req, res) => {
    let item;
    try {
      item = patientPortal.doctorUpdateAppointment(req.doctor.id, req.params.id, req.body || {});
    } catch (error) {
      if (DOCTOR_ERRORS.has(error?.code)) throw new ApiError(400, error.code, error.message);
      throw error;
    }
    if (!item) throw new ApiError(404, 'NOT_FOUND', 'Appointment not found.');
    await patientPortal.flush();
    const action = String(req.body?.action || '').toLowerCase();
    const when = `${item.dateLabel} at ${item.time}`;
    const messages = {
      confirm: ['Appointment confirmed', `${req.doctor.name} confirmed ${item.treatment} on ${when}.`],
      complete: ['Visit completed', `Your ${item.treatment} session was marked completed.`],
      cancel: ['Appointment cancelled', `${item.treatment} on ${when} was cancelled: ${item.cancelReason}`],
      reschedule: ['Appointment rescheduled', `${item.treatment} was moved to ${when}.`],
    };
    const [title, body] = messages[action];
    await notifyUser(item.patientUid, title, body, { appointmentId: item.id, open: 'PatientAppointmentDetail' });
    res.json({ ok: true, item });
  });

  app.get('/api/doctor/appointments/:id/document', ...doctorOnly, trail('doctor.read-document'), async (req, res) => {
    const detail = patientPortal.doctorAppointment(req.doctor.id, req.params.id);
    const meta = detail?.appointment?.document;
    if (!meta) throw new ApiError(404, 'NOT_FOUND', 'No document attached.');
    const data = await files.get('document', meta.id);
    if (!data) throw new ApiError(404, 'NOT_FOUND', 'Document file is no longer available.');
    res.json({ ok: true, name: meta.name, mimeType: meta.mimeType, data });
  });

  app.get('/api/doctor/availability', ...doctorOnly, (req, res) => {
    const date = String(req.query?.date || '').trim();
    res.json({ ok: true, ...patientPortal.availability(req.doctor.id, date) });
  });

  app.get('/api/doctor/patients', ...doctorOnly, trail('doctor.list-patients'), (req, res) => {
    res.json({ ok: true, items: patientPortal.doctorPatients(req.doctor.id) });
  });

  app.put('/api/doctor/patients/:uid/medical', ...doctorOnly, trail('doctor.edit-medical'), async (req, res) => {
    if (!patientPortal.doctorMayEditMedical(req.doctor.id, req.params.uid)) {
      throw new ApiError(404, 'NOT_FOUND', 'Patient not found.');
    }
    const record = patientPortal.saveMedical(req.params.uid, req.body || {}, req.doctor.name);
    await patientPortal.flush();
    await notifyUser(req.params.uid, 'Medical information updated', `${req.doctor.name} updated your medical information.`, {
      open: 'PatientMedical',
    });
    res.json({ ok: true, medical: record });
  });

  app.get('/api/doctor/schedule', ...doctorOnly, (req, res) => {
    res.json({ ok: true, ...patientPortal.doctorSchedule(req.doctor.id) });
  });

  app.get('/api/patient/medical', requireUser, requireRole('patient'), (req, res) => {
    res.json({ ok: true, medical: patientPortal.getMedical(req.user.uid) });
  });

  app.put('/api/patient/medical', requireUser, requireRole('patient'), async (req, res) => {
    const record = patientPortal.saveMedical(req.user.uid, req.body || {}, 'patient');
    await patientPortal.flush();
    res.json({ ok: true, medical: record });
  });

  app.get('/api/patient/catalog', requireUser, limitByUser('search', 600), requireRole('patient'), (_req, res) => {
    const branchId = String(_req.query?.branchId || '').trim();
    res.json({ ok: true, ...patientPortal.catalog({ branchId }) });
  });

  app.get('/api/patient/profile', requireUser, requireRole('patient'), async (req, res) => {
    const profile = await getPatientProfile(req.user.uid);
    res.json({ ok: true, profile });
  });

  app.put('/api/patient/profile', requireUser, requireRole('patient'), async (req, res) => {
    const region = String(req.body?.region || '').trim();
    const gender = String(req.body?.gender || '').trim();
    const phone = String(req.body?.phone || '').trim();
    const name = String(req.body?.name || req.user.name || '').trim();
    const validRegions = new Set(['UAE', 'KSA', 'Oman', 'Pakistan', 'USA']);
    const validGenders = new Set(['Female', 'Male', 'Prefer not to say']);

    if (!validRegions.has(region)) {
      throw new ApiError(400, 'INVALID_REGION', 'Select a valid region.');
    }
    if (!validGenders.has(gender)) {
      throw new ApiError(400, 'INVALID_GENDER', 'Select a valid gender.');
    }
    if (phone.length > 32) {
      throw new ApiError(400, 'INVALID_PHONE', 'Phone number is too long.');
    }
    if (name.length > 120) {
      throw new ApiError(400, 'INVALID_NAME', 'Name is too long.');
    }

    const profile = await savePatientProfile(req.user.uid, {
      name,
      region,
      gender,
      phone,
    });
    res.json({ ok: true, profile });
  });

  app.get('/api/patient/availability', requireUser, limitByUser('search', 600), requireRole('patient'), (req, res) => {
    const doctorId = String(req.query?.doctorId || '').trim();
    const date = String(req.query?.date || '').trim();
    res.json({ ok: true, ...patientPortal.availability(doctorId, date) });
  });

  app.get('/api/patient/appointments', requireUser, requireRole('patient'), (req, res) => {
    res.json({ ok: true, items: patientPortal.listAppointments(req.user.uid) });
  });

  app.post('/api/patient/appointments', requireUser, limitByUser('booking', 30), requireRole('patient'), async (req, res) => {
    // A booking needs a confirmed email address, so clinics can reach the patient.
    if (req.user.emailVerified === false) {
      if (await limitedBy(`verify:${req.user.uid}`, 3, 3600)) sendVerificationEmail(req.user.email, req.user.name);
      throw new ApiError(403, 'EMAIL_NOT_VERIFIED', 'Please confirm your email address first. We have sent you a confirmation link.');
    }
    try {
      const item = patientPortal.createAppointment(req.user.uid, req.user, req.body || {});
      await patientPortal.flush();
      await notifyManagers(item.doctorId, 'New appointment request', `${item.patientName}: ${item.treatment} with ${item.doctorName} on ${item.dateLabel}.`, {
        appointmentId: item.id,
      });
      await notifyDoctor(
        item.doctorId,
        'New appointment request',
        `${item.patientName} asked for ${item.treatment} on ${item.dateLabel} at ${item.time}.`,
        { appointmentId: item.id, open: 'DoctorAppointment' }
      );
      await notifications.publishEvent({
        uid: req.user.uid,
        type: 'bookingUpdates',
        title: 'Appointment request received',
        body: `${item.treatment} on ${item.dateLabel} at ${item.time} is awaiting clinic confirmation.`,
        meta: { appointmentId: item.id, open: 'PatientAppointmentDetail' },
        force: true,
      }).catch(() => {});
      res.status(201).json({ ok: true, item });
    } catch (error) {
      if (error?.code === 'INVALID_BOOKING' || error?.code === 'SLOT_UNAVAILABLE') {
        throw new ApiError(400, error.code, error.message);
      }
      throw error;
    }
  });

  app.patch('/api/patient/appointments/:id', requireUser, limitByUser('booking-change', 60), requireRole('patient'), async (req, res) => {
    try {
      const item = patientPortal.updateAppointment(req.user.uid, req.params.id, req.body || {});
      if (!item) throw new ApiError(404, 'NOT_FOUND', 'Appointment not found.');
      await patientPortal.flush();
      await notifyManagers(
        item.doctorId,
        item.status === 'canceled' ? 'Appointment cancelled by patient' : 'Patient asked to reschedule',
        `${item.patientName}: ${item.treatment} on ${item.dateLabel}.`,
        { appointmentId: item.id }
      );
      await notifyDoctor(
        item.doctorId,
        item.status === 'canceled' ? 'Appointment cancelled by patient' : 'Patient asked to reschedule',
        item.status === 'canceled'
          ? `${item.patientName} cancelled ${item.treatment} on ${item.dateLabel}.`
          : `${item.patientName} now asks for ${item.dateLabel} at ${item.time}. Please confirm.`,
        { appointmentId: item.id, open: 'DoctorAppointment' }
      );
      await notifications.publishEvent({
        uid: req.user.uid,
        type: 'bookingUpdates',
        title: item.status === 'canceled' ? 'Appointment cancelled' : 'Reschedule request received',
        body: item.status === 'canceled'
          ? `${item.treatment} was cancelled.`
          : `${item.treatment} is now requested for ${item.dateLabel} at ${item.time}.`,
        meta: { appointmentId: item.id, open: 'PatientAppointmentDetail' },
        force: true,
      }).catch(() => {});
      res.json({ ok: true, item });
    } catch (error) {
      if (error instanceof ApiError) throw error;
      if (error?.code === 'INVALID_STATUS' || error?.code === 'SLOT_UNAVAILABLE' || error?.code === 'INVALID_ACTION') {
        throw new ApiError(400, error.code, error.message);
      }
      throw error;
    }
  });

  app.get('/api/patient/followups', requireUser, requireRole('patient'), (req, res) => {
    res.json({ ok: true, items: patientPortal.followUps(req.user.uid) });
  });

  app.get('/api/patient/documents', requireUser, requireRole('patient'), (req, res) => {
    res.json({ ok: true, items: patientPortal.listDocuments(req.user.uid) });
  });

  // Attach a document (PDF / image, base64, max 5 MB) to one of the patient's appointments.
  app.post('/api/patient/documents', requireUser, limitByUser('document-upload', 30), requireRole('patient'), async (req, res) => {
    const appointmentId = String(req.body?.appointmentId || '').trim();
    const name = String(req.body?.name || '').trim();
    const mimeType = String(req.body?.mimeType || '').trim().toLowerCase();
    const data = String(req.body?.data || '').replace(/^data:[^,]*,/, '');
    if (!appointmentId || !name || !data) {
      throw new ApiError(400, 'INVALID_DOCUMENT', 'Appointment, file name and file data are required.');
    }
    if (!DOCUMENT_TYPES.has(mimeType)) {
      throw new ApiError(400, 'INVALID_DOCUMENT_TYPE', 'Upload a PDF, JPG, PNG or WebP file.');
    }
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
      throw new ApiError(400, 'INVALID_DOCUMENT', 'The file could not be read.');
    }
    const bytes = Buffer.from(data, 'base64');
    const size = bytes.length;
    if (name.length > 120) {
      throw new ApiError(400, 'INVALID_DOCUMENT', 'The file name is too long.');
    }
    // Trust the file's own bytes, not the label the app sent.
    const realType = bytes.slice(0, 5).toString() === '%PDF-' ? 'application/pdf' : imageType(bytes);
    if (realType !== mimeType) {
      throw new ApiError(400, 'INVALID_DOCUMENT_TYPE', 'The file is not a valid PDF, JPG, PNG or WebP.');
    }
    if (size > MAX_DOCUMENT_BYTES) {
      throw new ApiError(400, 'DOCUMENT_TOO_LARGE', 'Files can be up to 5 MB.');
    }
    let result;
    try {
      result = patientPortal.addDocument(req.user.uid, { appointmentId, name, mimeType, size });
    } catch (error) {
      if (error?.code === 'NOT_FOUND') throw new ApiError(404, 'NOT_FOUND', error.message);
      throw error;
    }
    await files.put('document', result.doc.id, data, mimeType);
    await patientPortal.flush();
    await Promise.all(result.replaced.map((oldId) => files.remove('document', oldId).catch(() => {})));
    res.status(201).json({ ok: true, item: result.doc });
  });

  app.get('/api/patient/documents/:id/content', requireUser, requireRole('patient'), async (req, res) => {
    const doc = patientPortal.getDocument(req.user.uid, req.params.id);
    if (!doc) throw new ApiError(404, 'NOT_FOUND', 'Document not found.');
    const data = await files.get('document', doc.id);
    if (!data) throw new ApiError(404, 'NOT_FOUND', 'Document file is no longer available.');
    res.json({ ok: true, name: doc.name, mimeType: doc.mimeType, data });
  });

  app.post('/api/notifications/read', requireUser, async (req, res) => {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids : undefined;
    const result = await notifications.markFeedRead(req.user.uid, ids);
    res.json({ ok: true, ...result });
  });

  app.post('/api/notifications/devices', requireUser, limitByUser('device', 30), async (req, res) => {
    const token = String(req.body?.token || '').trim();
    if (!token) throw new ApiError(400, 'INVALID_TOKEN', 'Push token is required.');
    const result = await notifications.registerDevice(req.user.uid, {
      token,
      platform: req.body?.platform,
    });
    res.json({ ok: true, ...result });
  });

  app.delete('/api/notifications/devices', requireUser, async (req, res) => {
    const token = String(req.body?.token || '').trim();
    if (!token) throw new ApiError(400, 'INVALID_TOKEN', 'Push token is required.');
    await notifications.unregisterDevice(req.user.uid, token);
    res.json({ ok: true });
  });

  // Publish a domain event; delivered on enabled channels (inApp / email / push).
  app.post('/api/notifications/events', requireUser, limitByUser('notify-event', 60), async (req, res) => {
    const type = String(req.body?.type || '');
    const title = String(req.body?.title || '').trim();
    const body = String(req.body?.body || '').trim();
    if (!type || !title || !body) {
      throw new ApiError(400, 'INVALID_EVENT', 'type, title, and body are required.');
    }
    // Self-notifications only: known alert types and sensible sizes.
    if (!ALERT_KEYS.includes(type) || title.length > 120 || body.length > 500) {
      throw new ApiError(400, 'INVALID_EVENT', 'Unknown event type, or the title/body is too long.');
    }
    const result = await notifications.publishEvent({
      uid: req.user.uid,
      type,
      title,
      body,
      meta: req.body?.meta || {},
      email: req.user.email || req.body?.email,
    });
    res.json({ ok: true, ...result });
  });

  // ── Head-office admin ──
  const admin = createAdminService({ store: patientPortal, users });
  // Super admins (developers / head of operations) may use every head-office route too.
  const adminOnly = [requireUser, requireRole('admin', 'super_admin')];
  const audit = createAudit(redis, storage.audit);
  // Every change made through the admin APIs is written to the audit log.
  app.use('/api/admin', (req, res, next) => {
    if (req.method !== 'GET') {
      res.on('finish', () => {
        if (res.statusCode < 400 && req.user) {
          audit.record(req.user, `${req.method} ${req.baseUrl}${req.path}`, { status: res.statusCode });
        }
      });
    }
    next();
  });
  const ADMIN_ERRORS = new Set(['INVALID_INPUT', 'NAME_IN_USE', 'BRANCH_HAS_APPOINTMENTS', 'EMAIL_EXISTS', 'LAST_MANAGER']);
  const run = async (task) => {
    try {
      return await task();
    } catch (error) {
      if (ADMIN_ERRORS.has(error?.code)) throw new ApiError(400, error.code, error.message);
      throw error;
    }
  };
  const must = (item, message) => {
    if (!item) throw new ApiError(404, 'NOT_FOUND', message);
    return item;
  };
  const regionOf = (req) => String(req.query?.region || '').trim();

  app.get('/api/admin/dashboard', ...adminOnly, async (req, res) => {
    res.json({ ok: true, ...(await admin.dashboard(regionOf(req))) });
  });

  app.get('/api/admin/analytics', ...adminOnly, (req, res) => {
    res.json({ ok: true, ...admin.analytics(regionOf(req)) });
  });

  app.get('/api/admin/appointments', ...adminOnly, (req, res) => {
    const items = admin.appointments({ region: regionOf(req), branchId: String(req.query?.branchId || '') });
    res.json({ ok: true, regions: patientPortal.regions.map((r) => r.key), items });
  });

  app.get('/api/admin/appointments/:id', ...adminOnly, trail('admin.read-appointment'), (req, res) => {
    const item = admin.appointments().find((a) => a.id === req.params.id);
    res.json({ ok: true, item: must(item, 'Appointment not found.') });
  });

  app.get('/api/admin/branches', ...adminOnly, async (req, res) => {
    res.json({
      ok: true,
      regions: patientPortal.regions.map((r) => r.key),
      items: await admin.listBranches(regionOf(req)),
    });
  });

  app.get('/api/admin/branches/:id', ...adminOnly, async (req, res) => {
    res.json({ ok: true, item: must(await admin.getBranch(req.params.id), 'Branch not found.') });
  });

  app.post('/api/admin/branches', ...adminOnly, async (req, res) => {
    const branch = await run(() => patientPortal.saveBranch(admin.branchInput(req.body || {})));
    await patientPortal.flush();
    res.status(201).json({ ok: true, item: await admin.getBranch(branch.id) });
  });

  app.patch('/api/admin/branches/:id', ...adminOnly, async (req, res) => {
    const current = must(patientPortal.branch(req.params.id), 'Branch not found.');
    const status = req.body?.status;
    await run(() => {
      if (status) return patientPortal.setBranchStatus(current.id, status);
      return patientPortal.saveBranch(admin.branchInput(req.body || {}, current), current.id);
    });
    await patientPortal.flush();
    res.json({ ok: true, item: await admin.getBranch(current.id) });
  });

  app.put('/api/admin/branches/:id/quotas/:treatmentId', ...adminOnly, async (req, res) => {
    const branch = must(patientPortal.branch(req.params.id), 'Branch not found.');
    must(
      patientPortal.branchTreatments(branch.id).find((t) => t.id === req.params.treatmentId),
      'Treatment not found.'
    );
    const target = Math.round(Number(req.body?.target));
    if (!(target >= 0 && target <= 10000)) throw new ApiError(400, 'INVALID_INPUT', 'Enter a target from 0 to 10000.');
    patientPortal.setQuota(branch.id, req.params.treatmentId, target);
    await patientPortal.flush();
    res.json({ ok: true, item: await admin.getBranch(branch.id) });
  });

  // Managers are Firebase accounts; they choose their own password from an emailed link.
  app.get('/api/admin/managers', ...adminOnly, async (_req, res) => {
    const items = (await admin.listStaff()).map((m) => ({
      ...m,
      branchName: patientPortal.branch(m.branchId)?.name || 'No branch',
    }));
    res.json({ ok: true, items });
  });

  const activeBranch = (id) => {
    const branch = patientPortal.branch(id);
    if (!branch || branch.status === 'inactive') throw new ApiError(400, 'INVALID_INPUT', 'Choose an active branch.');
    return branch;
  };

  async function sendSetupLink(email, name, role = 'clinic manager') {
    const link = await users.passwordSetupLink(email);
    try {
      await mailer.sendMail({
        to: email,
        subject: 'Set your Enfield Royal Clinics password',
        text: `Hello ${name},

A ${role} account was created for you. Choose your password here:
${link}

Enfield Royal Clinics`,
      });
      return true;
    } catch (error) {
      console.error(`[mail] setup link not sent: ${error.message}`);
      return false;
    }
  }

  app.post('/api/admin/managers', ...adminOnly, async (req, res) => {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const name = String(req.body?.name || '').trim().slice(0, 120);
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || name.length < 2) {
      throw new ApiError(400, 'INVALID_INPUT', 'Enter the manager name and a valid email.');
    }
    const branch = activeBranch(req.body?.branchId);
    const created = await run(() => users.createManager({ email, name, branchId: branch.id, region: branch.region }));
    const emailed = await sendSetupLink(email, name);
    res.status(201).json({ ok: true, item: { ...created, branchName: branch.name }, emailed });
  });

  const findManager = async (uid) => must((await admin.listStaff()).find((m) => m.uid === uid), 'Manager not found.');

  /** A branch with open bookings must not be left without any manager. */
  async function assertNotLastManager(manager) {
    const others = (await admin.listStaff()).filter(
      (m) => m.uid !== manager.uid && m.branchId === manager.branchId && !m.disabled
    );
    const open = patientPortal.openAppointments(manager.branchId).length;
    if (!manager.disabled && !others.length && open) {
      throw new ApiError(
        400,
        'LAST_MANAGER',
        `This is the only manager of a branch with ${open} open appointment(s). Add another manager first.`
      );
    }
  }

  app.patch('/api/admin/managers/:uid', ...adminOnly, async (req, res) => {
    const manager = await findManager(req.params.uid);
    const { branchId, disabled } = req.body || {};
    if (branchId && patientPortal.branchKey(branchId) !== manager.branchId) {
      const branch = activeBranch(branchId);
      await assertNotLastManager(manager);
      await users.setManagerBranch(manager.uid, branch.id, branch.region);
      patientPortal.rememberManager(manager.uid, branch.id);
    }
    if (disabled !== undefined) {
      if (disabled) await assertNotLastManager(manager);
      await users.setDisabled(manager.uid, Boolean(disabled));
    }
    await patientPortal.flush();
    const next = await findManager(manager.uid);
    res.json({ ok: true, item: { ...next, branchName: patientPortal.branch(next.branchId)?.name || 'No branch' } });
  });

  app.post('/api/admin/managers/:uid/password-link', ...adminOnly, async (req, res) => {
    const manager = await findManager(req.params.uid);
    res.json({ ok: true, emailed: await sendSetupLink(manager.email, manager.name) });
  });

  registerPlatform(app, {
    requireUser,
    requireRole,
    users,
    redis,
    audit,
    sendSetupLink,
    store: patientPortal,
    ApiError,
    mailConfigured: Boolean(config.smtp?.host),
  });
  const doctorLogins = registerDoctorLogins(app, { adminOnly, store: patientPortal, users, sendSetupLink, ApiError });
  registerSuperConsole(app, {
    superOnly: [requireUser, requireRole('super_admin')],
    store: patientPortal,
    storage,
    users,
    admin,
    redis,
    audit,
    files,
    notifications,
    ApiError,
    sendSetupLink,
    mailConfigured: Boolean(config.smtp?.host),
  });
  registerAccountDeletion(app, {
    requireUser,
    requireRole,
    store: patientPortal,
    storage,
    redis,
    files,
    notifications,
    users,
    notifyManagers,
    notifyDoctor,
    ApiError,
  });

  app.get('/api/admin/treatments', ...adminOnly, (_req, res) => {
    res.json({ ok: true, ...admin.treatments() });
  });

  app.post('/api/admin/treatments', ...adminOnly, async (req, res) => {
    const item = await run(() => patientPortal.saveBaseTreatment(admin.treatmentInput(req.body || {})));
    await patientPortal.flush();
    res.status(201).json({ ok: true, item });
  });

  app.patch('/api/admin/treatments/:id', ...adminOnly, async (req, res) => {
    const current = must(admin.treatments().items.find((t) => t.id === req.params.id), 'Treatment not found.');
    const item = await run(() =>
      patientPortal.saveBaseTreatment(admin.treatmentInput(req.body || {}, current), current.id)
    );
    await patientPortal.flush();
    res.json({ ok: true, item });
  });

  app.delete('/api/admin/treatments/:id', ...adminOnly, async (req, res) => {
    const item = must(patientPortal.retireBaseTreatment(req.params.id), 'Treatment not found.');
    await patientPortal.flush();
    res.json({ ok: true, item });
  });

  // Clinic-manager domain. All data is scoped from the verified token claim;
  // the client cannot choose another clinic by passing a query parameter.
  const manager = createManagerService({ store: patientPortal, contactFor: (...args) => patientContact(...args) });

  /** Remember which accounts manage which clinic, so they can be notified. */
  function trackManager(req, _res, next) {
    patientPortal.rememberManager(req.user.uid, patientPortal.branchKey(req.user.branchId));
    next();
  }
  const managerOnly = [requireUser, requireManager, trackManager];

  const found = (item, message) => {
    if (!item) throw new ApiError(404, 'NOT_FOUND', message);
    return item;
  };

  const MANAGER_ERRORS = new Set([
    'INVALID_STATUS', 'SLOT_UNAVAILABLE', 'INVALID_ACTION', 'DOCTOR_CONFIRMS',
    'INVALID_TREATMENT', 'EMAIL_IN_USE', 'DOCTOR_HAS_APPOINTMENTS',
  ]);
  const guard = (task) => {
    try {
      return task();
    } catch (error) {
      if (MANAGER_ERRORS.has(error?.code)) throw new ApiError(400, error.code, error.message);
      throw error;
    }
  };

  app.get('/api/manager/dashboard', ...managerOnly, (req, res) => {
    const data = manager.dashboard(req.user.branchId);
    if (!data) throw new ApiError(403, 'CLINIC_NOT_FOUND', 'The assigned clinic could not be found.');
    res.json({ ok: true, ...data });
  });

  app.get('/api/manager/appointments', ...managerOnly, (req, res) => {
    const items = manager.appointments(req.user.branchId);
    res.json({ ok: true, stats: manager.stats(items), items });
  });

  app.get('/api/manager/appointments/:id', ...managerOnly, trail('manager.read-appointment'), (req, res) => {
    const item = manager.appointments(req.user.branchId).find((a) => a.id === req.params.id);
    res.json({ ok: true, item: found(item, 'Appointment not found.') });
  });

  app.get('/api/manager/availability', ...managerOnly, (req, res) => {
    const doctor = patientPortal.doctorRecord(String(req.query?.doctorId || ''));
    if (!doctor || doctor.branchId !== patientPortal.branchKey(req.user.branchId)) {
      throw new ApiError(404, 'NOT_FOUND', 'Doctor not found.');
    }
    res.json({ ok: true, ...patientPortal.availability(doctor.id, String(req.query?.date || '')) });
  });

  app.get('/api/manager/appointment-requests', ...managerOnly, (req, res) => {
    res.json({ ok: true, ...manager.listRequests(req.user.branchId) });
  });

  app.get('/api/manager/appointment-requests/:id', ...managerOnly, async (req, res) => {
    const item = await manager.getRequest(req.user.branchId, req.params.id);
    res.json({ ok: true, item: found(item, 'Appointment request not found.') });
  });

  app.patch('/api/manager/appointment-requests/:id', ...managerOnly, async (req, res) => {
    const body = req.body || {};
    const action = String(body.action || '').trim().toLowerCase();
    const updated = guard(() =>
      patientPortal.managerUpdateAppointment(req.user.branchId, req.params.id, {
        action,
        reason: body.reason,
        date: body.requestedDate,
        time: body.requestedTime,
      })
    );
    found(updated, 'Appointment request not found.');
    await patientPortal.flush();
    const when = `${updated.dateLabel} at ${updated.time}`;
    const [title, text] = {
      approve: ['Appointment confirmed', `${updated.treatment} on ${when} was confirmed by the clinic.`],
      reject: ['Appointment cancelled', `${updated.treatment} on ${when} was cancelled by the clinic: ${updated.cancelReason}`],
      reschedule: ['Appointment time changed', `The clinic moved ${updated.treatment} to ${when}.`],
    }[action];
    await notifyUser(updated.patientUid, title, text, { appointmentId: updated.id, open: 'PatientAppointmentDetail' });
    await notifyDoctor(updated.doctorId, title, `${updated.patientName}: ${updated.treatment} on ${when}.`, {
      appointmentId: updated.id,
      open: 'DoctorAppointment',
    });
    res.json({ ok: true, item: await manager.getRequest(req.user.branchId, req.params.id) });
  });

  app.get('/api/manager/treatments', ...managerOnly, (req, res) => {
    res.json({ ok: true, ...manager.listTreatments(req.user.branchId) });
  });

  const oneTreatment = (branchId, id) => {
    const item = patientPortal.branchTreatments(branchId).find((t) => t.id === id);
    return item ? manager.treatmentView(branchId, item) : null;
  };

  app.get('/api/manager/treatments/:id', ...managerOnly, (req, res) => {
    res.json({ ok: true, item: found(oneTreatment(req.user.branchId, req.params.id), 'Treatment not found.') });
  });

  app.post('/api/manager/treatments', ...managerOnly, async (req, res) => {
    const branchId = req.user.branchId;
    const id = guard(() => patientPortal.saveTreatment(branchId, manager.treatmentInput(branchId, req.body || {})));
    await patientPortal.flush();
    res.status(201).json({ ok: true, item: oneTreatment(branchId, id) });
  });

  app.patch('/api/manager/treatments/:id', ...managerOnly, async (req, res) => {
    const branchId = req.user.branchId;
    const current = found(
      patientPortal.branchTreatments(branchId).find((t) => t.id === req.params.id),
      'Treatment not found.'
    );
    guard(() =>
      patientPortal.saveTreatment(branchId, manager.treatmentInput(branchId, req.body || {}, current), current.id)
    );
    await patientPortal.flush();
    res.json({ ok: true, item: oneTreatment(branchId, current.id) });
  });

  app.delete('/api/manager/treatments/:id', ...managerOnly, async (req, res) => {
    const item = found(oneTreatment(req.user.branchId, req.params.id), 'Treatment not found.');
    patientPortal.removeTreatment(req.user.branchId, req.params.id);
    await patientPortal.flush();
    res.json({ ok: true, item });
  });

  app.get('/api/manager/doctors', ...managerOnly, (req, res) => {
    res.json({ ok: true, departments: manager.DEPARTMENTS, items: manager.listDoctors(req.user.branchId) });
  });

  app.get('/api/manager/patients', ...managerOnly, trail('manager.list-patients'), async (req, res) => {
    res.json({ ok: true, ...(await manager.listPatients(req.user.branchId)) });
  });

  app.get('/api/manager/patients/:id', ...managerOnly, trail('manager.read-patient'), async (req, res) => {
    const item = await manager.getPatient(req.user.branchId, req.params.id);
    res.json({ ok: true, item: found(item, 'Patient not found.') });
  });

  app.get('/api/manager/alerts', requireUser, requireManager, (req, res) => {
    const data = staff.listManagerAlerts(patientPortal.branchKey(req.user.branchId));
    res.json({ ok: true, ...data });
  });

  app.get('/api/manager/alerts/:id', requireUser, requireManager, (req, res) => {
    const item = staff.getManagerAlert(patientPortal.branchKey(req.user.branchId), req.params.id);
    if (!item) throw new ApiError(404, 'NOT_FOUND', 'Alert not found.');
    res.json({ ok: true, item });
  });

  async function publishScheduleNotify({ uid, title, body, meta = {} }) {
    if (!uid) return null;
    try {
      return await notifications.publishEvent({
        uid,
        type: 'bookingUpdates',
        title,
        body,
        meta: { kind: 'doctor_schedule', ...meta },
        force: true,
      });
    } catch {
      return null;
    }
  }

  async function notifyClinicManagers(branchId, { title, body, meta = {} }) {
    const uids = new Set(patientPortal.managerUidsFor(branchId));
    await Promise.all(
      [...uids].map((uid) => publishScheduleNotify({ uid, title, body, meta: { open: 'ManagerAlerts', ...meta } }))
    );
  }

  app.patch('/api/manager/alerts/:id', requireUser, requireManager, async (req, res) => {
    const existing = staff.getManagerAlert(patientPortal.branchKey(req.user.branchId), req.params.id);
    if (existing && existing.targetBranchId !== patientPortal.branchKey(req.user.branchId)) {
      throw new ApiError(404, 'NOT_FOUND', 'Alert not found.');
    }
    const item = staff.updateManagerAlert(patientPortal.branchKey(req.user.branchId), req.params.id, req.body || {});
    if (!item) throw new ApiError(404, 'NOT_FOUND', 'Alert not found.');

    // A manager decision changes what patients can book, so save it.
    if (item.type === 'doctor_schedule' && item.scheduleRequestId) {
      const decided = staff.getDoctorScheduleRequest(item.scheduleRequestId);
      if (decided) {
        patientPortal.saveScheduleRequest(decided);
        await patientPortal.flush();
      }
    }

    if (item.type === 'doctor_schedule' && item.resolvedAction) {
      const approved = item.resolvedAction === 'approve';
      const modeLabel = item.mode === 'leave' ? 'leave request' : 'schedule change';
      const status = approved ? 'approved' : 'declined';
      const sharedMeta = {
        alertId: item.id,
        scheduleRequestId: item.scheduleRequestId || null,
        status,
        mode: item.mode || 'hours',
      };

      // Live notify doctor + confirming manager (no re-login required).
      await Promise.all([
        publishScheduleNotify({
          uid: item.doctorUid,
          title: approved ? 'Schedule request approved' : 'Schedule request declined',
          body: approved
            ? `Your ${modeLabel} was approved by the clinic manager.`
            : `Your ${modeLabel} was declined by the clinic manager.`,
          meta: sharedMeta,
        }),
        publishScheduleNotify({
          uid: req.user.uid,
          title: approved ? 'You approved a doctor request' : 'You declined a doctor request',
          body: approved
            ? `${item.doctorName || 'Doctor'}'s ${modeLabel} is now approved.`
            : `${item.doctorName || 'Doctor'}'s ${modeLabel} was declined.`,
          meta: { ...sharedMeta, open: 'ManagerAlerts' },
        }),
      ]);
    }

    res.json({ ok: true, item });
  });

  app.post('/api/doctor/schedule-requests', ...doctorOnly, async (req, res) => {
    const body = req.body || {};
    const datePattern = /^\d{4}-\d{2}-\d{2}$/;
    if (body.mode === 'leave') {
      const from = String(body.leaveFrom || '');
      const to = String(body.leaveTo || from);
      if (!datePattern.test(from) || !datePattern.test(to) || to < from) {
        throw new ApiError(400, 'INVALID_LEAVE', 'Choose the first and last day of your leave.');
      }
    }
    const created = staff.createDoctorScheduleRequest({
      mode: body.mode,
      doctorUid: req.user.uid,
      doctorId: req.doctor.id,
      leaveFrom: body.mode === 'leave' ? body.leaveFrom : null,
      leaveTo: body.mode === 'leave' ? body.leaveTo || body.leaveFrom : null,
      doctorName: req.doctor.name,
      branchId: req.doctor.branchId,
      preferDay: body.preferDay || null,
      preferTime: body.preferTime || null,
      reason: body.reason || '',
      weeklySchedule: body.weeklySchedule || null,
    });

    patientPortal.saveScheduleRequest(created.request);
    await patientPortal.flush();

    const modeLabel = created.request.mode === 'leave' ? 'leave request' : 'working hours change';
    const title = created.alert?.title || 'Doctor schedule request';
    const requestBody =
      created.alert?.body ||
      `${created.request.doctorName} submitted a ${modeLabel} for approval.`;
    const meta = {
      alertId: created.alert?.id || null,
      scheduleRequestId: created.request.id,
      mode: created.request.mode,
      status: 'pending',
    };

    // Live notify every clinic manager + the doctor (SSE / in-app feed).
    await Promise.all([
      notifyClinicManagers(created.request.branchId, { title, body: requestBody, meta }),
      publishScheduleNotify({
        uid: req.user.uid,
        title: 'Schedule request sent',
        body: `Your ${modeLabel} was sent to the clinic manager for approval.`,
        meta,
      }),
    ]);

    res.status(201).json({ ok: true, item: created.request, alert: created.alert });
  });

  app.get('/api/doctor/schedule-requests', requireUser, requireRole('doctor'), (req, res) => {
    const items = staff.listDoctorScheduleRequests({ doctorUid: req.user.uid });
    res.json({ ok: true, items });
  });

  app.get('/api/doctor/schedule-requests/:id', requireUser, requireRole('doctor'), (req, res) => {
    const item = staff.getDoctorScheduleRequest(req.params.id);
    if (!item || (item.doctorUid && item.doctorUid !== req.user.uid)) {
      throw new ApiError(404, 'NOT_FOUND', 'Schedule request not found.');
    }
    res.json({ ok: true, item });
  });

  function normalizeWeeklySchedule(raw) {
    const days = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
    if (!raw || typeof raw !== 'object') return null;
    const weekly = {};
    let any = false;
    for (const day of days) {
      const item = raw[day];
      if (!item || typeof item !== 'object') {
        weekly[day] = { enabled: false, start: '09:00 AM', end: '05:00 PM' };
        continue;
      }
      const enabled = Boolean(item.enabled);
      if (enabled) any = true;
      weekly[day] = {
        enabled,
        start: String(item.start || '09:00 AM').trim(),
        end: String(item.end || '05:00 PM').trim(),
      };
    }
    return any ? weekly : null;
  }

  function doctorInput(body) {
    const name = String(body?.name || '').trim();
    const specialty = String(body?.specialty || '').trim();
    if (!name || !specialty) {
      throw new ApiError(400, 'INVALID_DOCTOR', 'name and specialty are required.');
    }
    const contact = body?.contact || {};
    const weeklySchedule = normalizeWeeklySchedule(body?.weeklySchedule);
    const firstDay = weeklySchedule
      ? Object.values(weeklySchedule).find((d) => d.enabled)
      : null;
    return {
      name,
      specialty,
      department: String(body?.department || '').trim(),
      photo: body?.photo ? String(body.photo).trim() : null,
      status: body?.status === 'inactive' ? 'inactive' : undefined,
      availability: String(body?.availability || 'Available').trim(),
      schedule: {
        start: String(body?.schedule?.start || firstDay?.start || '09:00 AM').trim(),
        end: String(body?.schedule?.end || firstDay?.end || '05:00 PM').trim(),
      },
      weeklySchedule,
      contact: {
        phone: String(contact.phone || '').trim(),
        email: String(contact.email || '').trim(),
      },
    };
  }

  const oneDoctor = (branchId, id) => {
    const item = patientPortal.branchDoctors(branchId).find((d) => d.id === id);
    return item ? manager.doctorView(branchId, item) : null;
  };

  app.get('/api/manager/doctors/:id', ...managerOnly, (req, res) => {
    res.json({ ok: true, item: found(oneDoctor(req.user.branchId, req.params.id), 'Doctor not found.') });
  });

  app.post('/api/manager/doctors', ...managerOnly, async (req, res) => {
    const doctor = guard(() => patientPortal.saveDoctor(req.user.branchId, doctorInput(req.body)));
    await patientPortal.flush();
    // With an email and invite:true the manager also gives this doctor a sign-in:
    // the account is tied to the manager's own branch and a password link is emailed.
    if (req.body?.invite === true) {
      const claimed = await limitedBy(`doctor-invite:${req.user.uid}`, 20, 3600);
      try {
        if (!claimed) throw new ApiError(429, 'RATE_LIMITED', 'Too many invitations. Please try again later.');
        const { emailed } = await doctorLogins.createLogin(doctor, req.body?.contact?.email);
        await audit.record(req.user, 'manager.invite-doctor', { target: doctor.id, branchId: req.user.branchId });
        return res.status(201).json({ ok: true, needsLogin: false, emailed, item: manager.doctorView(req.user.branchId, doctor) });
      } catch (error) {
        // No half-finished doctor: remove the profile that was just made.
        try { patientPortal.deactivateDoctor(req.user.branchId, doctor.id); await patientPortal.flush(); } catch { /* new profile has no bookings */ }
        throw error;
      }
    }
    // Without an invite, only the profile exists. Head office creates the sign-in (and the
    // email with the password link), so tell the head-office admins one is needed.
    const needsLogin = !patientPortal.doctorHasLogin(doctor.id);
    if (needsLogin && typeof users.listStaff === 'function') {
      const branchName = patientPortal.branch(req.user.branchId)?.name || 'a branch';
      users
        .listStaff('admin')
        .then((admins) =>
          Promise.all(
            admins
              .filter((admin) => !admin.disabled)
              .map((admin) =>
                notifyUser(admin.uid, 'New doctor needs a login', `${doctor.name} was added at ${branchName}. Open Doctors and send the sign-in invitation.`, {
                  doctorId: doctor.id,
                })
              )
          )
        )
        .catch((error) => console.error(`[notify] admins not told about new doctor: ${error.message}`));
    }
    res.status(201).json({ ok: true, needsLogin, item: manager.doctorView(req.user.branchId, doctor) });
  });

  const ownDoctor = (req) => {
    const doctor = patientPortal.doctorRecord(req.params.id);
    if (!doctor || doctor.branchId !== patientPortal.branchKey(req.user.branchId)) {
      throw new ApiError(404, 'NOT_FOUND', 'Doctor not found.');
    }
    return doctor;
  };

  app.post('/api/manager/doctors/:id/login', ...managerOnly, limitByUser('doctor-invite', 20), async (req, res) => {
    const doctor = ownDoctor(req);
    const { emailed } = await doctorLogins.createLogin(doctor, req.body?.email);
    await audit.record(req.user, 'manager.invite-doctor', { target: doctor.id, branchId: req.user.branchId });
    res.status(201).json({ ok: true, emailed, item: manager.doctorView(req.user.branchId, doctor) });
  });

  app.post('/api/manager/doctors/:id/login/password-link', ...managerOnly, limitByUser('doctor-invite', 20), async (req, res) => {
    const doctor = ownDoctor(req);
    res.json({ ok: true, emailed: await doctorLogins.resendLink(doctor) });
  });

  app.patch('/api/manager/doctors/:id', ...managerOnly, async (req, res) => {
    const doctor = guard(() => patientPortal.saveDoctor(req.user.branchId, doctorInput(req.body), req.params.id));
    found(doctor, 'Doctor not found.');
    await patientPortal.flush();
    res.json({ ok: true, item: manager.doctorView(req.user.branchId, doctor) });
  });

  app.delete('/api/manager/doctors/:id', ...managerOnly, async (req, res) => {
    const doctor = guard(() => patientPortal.deactivateDoctor(req.user.branchId, req.params.id));
    found(doctor, 'Doctor not found.');
    await patientPortal.flush();
    res.json({ ok: true, item: doctor });
  });

  // Real-time stream (SSE). Expo Go can also poll /feed; this is for live updates.
  app.get('/api/notifications/stream', requireUser, async (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const send = (payload) => {
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    };

    // Registered first: a client that leaves while the feed loads must not leak a subscription.
    let closed = false;
    let heartbeat = null;
    let unsubscribe = null;
    req.on('close', () => {
      closed = true;
      if (heartbeat) clearInterval(heartbeat);
      if (unsubscribe) unsubscribe();
    });

    send({ type: 'connected', at: new Date().toISOString() });
    const existing = await notifications.listFeed(req.user.uid, 10);
    if (closed) return;
    send({ type: 'snapshot', items: existing });

    unsubscribe = notifications.subscribe(req.user.uid, (item) => {
      send({ type: 'notification', item });
    });
    heartbeat = setInterval(() => {
      res.write(`: ping\n\n`);
    }, 25000);
  });

  app.use((_req, res) => {
    res.status(404).json({ ok: false, error: 'NOT_FOUND', message: 'Not found.' });
  });

  // Express needs all four arguments to treat this as the error handler.
  // eslint-disable-next-line no-unused-vars
  app.use((error, _req, res, _next) => {
    if (error instanceof ResetError || error instanceof ApiError) {
      if (error.extra?.retryAfterSeconds) {
        res.set('Retry-After', String(error.extra.retryAfterSeconds));
      }
      return res
        .status(error.status)
        .json({ ok: false, error: error.code, message: error.message, ...(error.extra || {}) });
    }
    // The change did not reach the database: say so instead of reporting success.
    if (error?.code === 'SAVE_FAILED' || error?.code === 'SLOT_UNAVAILABLE') {
      const status = error.code === 'SAVE_FAILED' ? 503 : 409;
      return res.status(status).json({ ok: false, error: error.code, message: error.message });
    }
    if (error?.type === 'entity.parse.failed') {
      return res.status(400).json({ ok: false, error: 'BAD_JSON', message: 'Invalid request body.' });
    }
    console.error('[api] unexpected error:', error);
    return res
      .status(500)
      .json({ ok: false, error: 'SERVER_ERROR', message: 'Something went wrong. Please try again.' });
  });

  // The server waits for this before accepting requests.
  app.locals.ready = ready;
  return app;
}

module.exports = { createApp };
