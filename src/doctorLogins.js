/**
 * Head office gives doctors their sign-in accounts. A doctor profile is created
 * by the clinic manager; the account is linked to it by id.
 */
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

function registerDoctorLogins(app, { adminOnly, store, users, sendSetupLink, ApiError }) {
  const listAccounts = async () => (typeof users.listStaff === 'function' ? users.listStaff('doctor') : []);
  const mail = (value) => String(value || '').trim().toLowerCase();
  const accountFor = (doctor, accounts) =>
    accounts.find((a) => a.doctorId === doctor.id) ||
    accounts.find((a) => !a.doctorId && doctor.email && mail(a.email) === mail(doctor.email)) ||
    null;

  function view(doctor, accounts) {
    const account = accountFor(doctor, accounts);
    return {
      id: doctor.id,
      name: doctor.name,
      specialty: doctor.specialty,
      photo: doctor.photo || null,
      branchId: doctor.branchId,
      branchName: store.branch(doctor.branchId)?.name || 'Unknown branch',
      email: account?.email || doctor.email || '',
      signsIn: store.doctorHasLogin(doctor.id),
      account: account
        ? { uid: account.uid, email: account.email, disabled: account.disabled, lastSignIn: account.lastSignIn }
        : null,
    };
  }

  const doctorOr404 = (id) => {
    const doctor = store.allDoctors().find((item) => item.id === id);
    if (!doctor) throw new ApiError(404, 'NOT_FOUND', 'Doctor not found.');
    return doctor;
  };

  async function withAccount(id) {
    const doctor = doctorOr404(id);
    const account = accountFor(doctor, await listAccounts());
    if (!account) throw new ApiError(404, 'NOT_FOUND', 'This doctor has no login yet.');
    return { doctor, account };
  }

  const reply = async (res, id, extra = {}, status = 200) =>
    res.status(status).json({ ok: true, item: view(doctorOr404(id), await listAccounts()), ...extra });

  /**
   * The one way a doctor gets a sign-in: the account is built from the doctor's
   * own branch record (never from the request), then a set-password link is emailed.
   */
  async function createLogin(doctor, rawEmail) {
    const email = mail(rawEmail);
    if (!EMAIL.test(email)) throw new ApiError(400, 'INVALID_INPUT', 'Enter a valid email.');
    if (accountFor(doctor, await listAccounts())) {
      throw new ApiError(400, 'HAS_LOGIN', 'This doctor already has a login.');
    }
    if (store.allDoctors().some((item) => item.id !== doctor.id && mail(item.email) === email)) {
      throw new ApiError(400, 'EMAIL_IN_USE', 'Another doctor already uses this email.');
    }
    const branch = store.branch(doctor.branchId);
    if (!branch || branch.status === 'inactive') {
      throw new ApiError(400, 'INVALID_INPUT', "This doctor's branch is not active.");
    }
    try {
      await users.createDoctor({ email, name: doctor.name, doctorId: doctor.id, branchId: branch.id, region: branch.region });
    } catch (error) {
      if (error?.code === 'EMAIL_EXISTS') throw new ApiError(400, error.code, error.message);
      throw error;
    }
    store.setDoctorLogin(doctor.id, { email, disabled: false });
    await store.flush();
    return { email, emailed: await sendSetupLink(email, doctor.name, 'doctor') };
  }

  async function resendLink(doctor) {
    const account = accountFor(doctor, await listAccounts());
    if (!account) throw new ApiError(404, 'NOT_FOUND', 'This doctor has no login yet.');
    return sendSetupLink(account.email, doctor.name, 'doctor');
  }

  app.get('/api/admin/doctors', ...adminOnly, async (_req, res) => {
    const accounts = await listAccounts();
    const items = store
      .allDoctors()
      .map((doctor) => view(doctor, accounts))
      .sort((a, b) => a.branchName.localeCompare(b.branchName) || a.name.localeCompare(b.name));
    res.json({ ok: true, items });
  });

  app.post('/api/admin/doctors/:id/login', ...adminOnly, async (req, res) => {
    const doctor = doctorOr404(req.params.id);
    const { emailed } = await createLogin(doctor, req.body?.email);
    await reply(res, doctor.id, { emailed }, 201);
  });

  app.patch('/api/admin/doctors/:id/login', ...adminOnly, async (req, res) => {
    const { doctor, account } = await withAccount(req.params.id);
    if (typeof req.body?.disabled !== 'boolean') {
      throw new ApiError(400, 'INVALID_INPUT', 'Say whether the login is enabled or disabled.');
    }
    await users.setDisabled(account.uid, req.body.disabled);
    // While disabled, the clinic manager confirms this doctor's bookings.
    store.setDoctorLogin(doctor.id, { disabled: req.body.disabled });
    await store.flush();
    await reply(res, doctor.id);
  });

  app.post('/api/admin/doctors/:id/login/password-link', ...adminOnly, async (req, res) => {
    const { doctor } = await withAccount(req.params.id);
    res.json({ ok: true, emailed: await resendLink(doctor) });
  });

  return { createLogin, resendLink };
}

module.exports = { registerDoctorLogins };
