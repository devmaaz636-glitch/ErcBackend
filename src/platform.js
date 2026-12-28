/**
 * Developer / super-admin area: who holds head-office (admin) accounts, a
 * record of every change made through the admin APIs, and a health summary.
 * Super admins are created from the command line (npm run create-staff) or by an
 * existing super admin in the super console (/api/super/people). This admin list
 * can only create ordinary head-office admins.
 */
const AUDIT_KEY = 'audit:log';
const AUDIT_MAX = 2000;

/**
 * Writes to the database when there is one (kept for good), otherwise to a
 * capped Redis list.
 */
function createAudit(redis, db) {
  return {
    async record(user, action, detail = {}) {
      const entry = {
        at: new Date().toISOString(),
        actorUid: user?.uid || '',
        actorEmail: user?.email || '',
        actorRole: user?.role || '',
        action,
        ...detail,
      };
      try {
        if (db) return await db.add(entry);
        await redis.lpush(AUDIT_KEY, JSON.stringify(entry));
        await redis.ltrim(AUDIT_KEY, 0, AUDIT_MAX - 1);
      } catch (error) {
        console.error(`[audit] not recorded: ${error.message}`);
      }
    },
    async list(limit = 100) {
      if (db) return db.list(Math.min(limit, 1000));
      const rows = await redis.lrange(AUDIT_KEY, 0, Math.min(limit, AUDIT_MAX) - 1);
      return rows.map((row) => {
        try {
          return JSON.parse(row);
        } catch {
          return null;
        }
      }).filter(Boolean);
    },
  };
}

function registerPlatform(app, { requireUser, requireRole, users, redis, audit, sendSetupLink, store, ApiError, mailConfigured }) {
  const superOnly = [requireUser, requireRole('super_admin')];
  const emailOk = (value) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value);

  const findAdmin = async (uid) => {
    const found = (await users.listStaff('admin')).find((a) => a.uid === uid);
    if (!found) throw new ApiError(404, 'NOT_FOUND', 'Admin account not found.');
    return found;
  };

  app.get('/api/platform/admins', ...superOnly, async (_req, res) => {
    res.json({ ok: true, items: await users.listStaff('admin') });
  });

  app.post('/api/platform/admins', ...superOnly, async (req, res) => {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const name = String(req.body?.name || '').trim().slice(0, 120);
    if (!emailOk(email) || name.length < 2) {
      throw new ApiError(400, 'INVALID_INPUT', 'Enter the admin name and a valid email.');
    }
    let created;
    try {
      created = await users.createAdmin({ email, name });
    } catch (error) {
      if (error?.code === 'EMAIL_EXISTS') throw new ApiError(400, 'EMAIL_EXISTS', error.message);
      throw error;
    }
    const emailed = await sendSetupLink(email, name, 'head office admin');
    await audit.record(req.user, 'admin.create', { target: email });
    res.status(201).json({ ok: true, item: created, emailed });
  });

  app.patch('/api/platform/admins/:uid', ...superOnly, async (req, res) => {
    const target = await findAdmin(req.params.uid);
    if (req.body?.disabled === undefined) throw new ApiError(400, 'INVALID_INPUT', 'Nothing to change.');
    await users.setDisabled(target.uid, Boolean(req.body.disabled));
    await audit.record(req.user, req.body.disabled ? 'admin.disable' : 'admin.enable', { target: target.email });
    res.json({ ok: true, item: await findAdmin(target.uid) });
  });

  app.post('/api/platform/admins/:uid/password-link', ...superOnly, async (req, res) => {
    const target = await findAdmin(req.params.uid);
    const emailed = await sendSetupLink(target.email, target.name, 'head office admin');
    await audit.record(req.user, 'admin.password-link', { target: target.email });
    res.json({ ok: true, emailed });
  });

  app.get('/api/platform/audit', ...superOnly, async (req, res) => {
    const limit = Math.max(1, Math.min(500, Number(req.query?.limit) || 100));
    res.json({ ok: true, items: await audit.list(limit) });
  });

  app.get('/api/platform/status', ...superOnly, async (_req, res) => {
    let redisOk = true;
    try {
      await redis.ping();
    } catch {
      redisOk = false;
    }
    const [admins, managers, supers] = await Promise.all([
      users.listStaff('admin'),
      users.listStaff('clinic_manager'),
      users.listStaff('super_admin'),
    ]);
    res.json({
      ok: true,
      checkedAt: new Date().toISOString(),
      services: { api: true, redis: redisOk, mail: Boolean(mailConfigured) },
      accounts: {
        superAdmins: supers.length,
        admins: admins.length,
        activeAdmins: admins.filter((a) => !a.disabled).length,
        managers: managers.length,
      },
      branches: store.branches().filter((branch) => !branch.seeded).length,
    });
  });
}

module.exports = { createAudit, registerPlatform };
