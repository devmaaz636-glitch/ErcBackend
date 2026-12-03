/**
 * A patient deletes their own account.
 *
 * Removed: profile, medical record, uploaded files, notifications and the
 * sign-in account. Open bookings are cancelled. Past appointments stay for the
 * clinic's records, with everything identifying the patient taken out.
 */
const { createRedisStorage } = require('./storage/redisStorage');

const RECENT_SIGN_IN_SECONDS = 5 * 60;

/** After the PostgreSQL move, Redis still holds the old copy: clean it too. */
async function scrubOldRedisCopy({ redis, storage }, uid) {
  if (storage.kind !== 'postgres') return;
  const old = createRedisStorage(redis);
  await redis.del(`patient-profile:${uid}`);
  const state = await old.load();
  if (!state) return;
  for (const part of ['appointments', 'documents', 'medical']) {
    if (state[part]) delete state[part][uid];
  }
  await old.save(state);
}

function registerAccountDeletion(app, deps) {
  const { requireUser, requireRole, store, storage, redis, files, notifications, users, notifyManagers, notifyDoctor, ApiError } =
    deps;

  app.delete('/api/patient/account', requireUser, requireRole('patient'), async (req, res) => {
    const age = Date.now() / 1000 - Number(req.user.authTime || 0);
    if (!(age <= RECENT_SIGN_IN_SECONDS)) {
      throw new ApiError(403, 'REAUTH_REQUIRED', 'Confirm your password again to delete your account.');
    }
    const { uid } = req.user;
    const { cancelled, documentIds } = store.erasePatient(uid);
    await store.flush();

    for (const id of documentIds) await files.remove('document', id);
    await storage.deleteProfile(uid);
    await scrubOldRedisCopy({ redis, storage }, uid);
    await notifications.eraseUser(uid);
    // Last, so that a failure above can simply be retried by the same person.
    await users.deleteUser(uid);

    for (const item of cancelled) {
      const body = `${item.treatment} on ${item.dateLabel} at ${item.time} was cancelled: the patient closed their account.`;
      await notifyManagers(item.doctorId, 'Appointment cancelled', body, { appointmentId: item.id });
      await notifyDoctor(item.doctorId, 'Appointment cancelled', body, {
        appointmentId: item.id,
        open: 'DoctorAppointment',
      });
    }
    res.json({ ok: true, cancelled: cancelled.length });
  });
}

module.exports = { registerAccountDeletion };
