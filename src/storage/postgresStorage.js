/**
 * PostgreSQL storage: a table per record type. A save writes only the rows that
 * changed, in one transaction. The database itself refuses a second active
 * booking for the same doctor, date and time.
 *
 * Booking rules still run against an in-memory copy, so run ONE backend
 * instance. Querying the database directly per request is a later step.
 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS appointments (
  id text PRIMARY KEY, patient_uid text NOT NULL, doctor_id text NOT NULL, branch_id text,
  date text NOT NULL, time text NOT NULL, status text NOT NULL, data jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now());
CREATE UNIQUE INDEX IF NOT EXISTS appointments_one_per_slot
  ON appointments (doctor_id, date, time) WHERE status <> 'canceled';
CREATE INDEX IF NOT EXISTS appointments_patient ON appointments (patient_uid);
CREATE INDEX IF NOT EXISTS appointments_branch_date ON appointments (branch_id, date);
CREATE TABLE IF NOT EXISTS documents (id text PRIMARY KEY, patient_uid text NOT NULL, data jsonb NOT NULL);
CREATE TABLE IF NOT EXISTS medical_records (patient_uid text PRIMARY KEY, data jsonb NOT NULL);
CREATE TABLE IF NOT EXISTS patient_profiles (uid text PRIMARY KEY, data jsonb NOT NULL);
CREATE TABLE IF NOT EXISTS doctors (id text PRIMARY KEY, position integer NOT NULL, data jsonb NOT NULL);
CREATE TABLE IF NOT EXISTS custom_treatments (id text PRIMARY KEY, data jsonb NOT NULL);
CREATE TABLE IF NOT EXISTS treatment_overrides (
  branch_id text NOT NULL, treatment_id text NOT NULL, data jsonb NOT NULL, PRIMARY KEY (branch_id, treatment_id));
CREATE TABLE IF NOT EXISTS removed_treatments (
  branch_id text NOT NULL, treatment_id text NOT NULL, PRIMARY KEY (branch_id, treatment_id));
CREATE TABLE IF NOT EXISTS schedule_requests (id text PRIMARY KEY, data jsonb NOT NULL);
CREATE TABLE IF NOT EXISTS doctor_logins (doctor_id text PRIMARY KEY, uid text NOT NULL);
CREATE TABLE IF NOT EXISTS manager_logins (uid text PRIMARY KEY, branch_id text NOT NULL);
CREATE TABLE IF NOT EXISTS branches (id text PRIMARY KEY, position integer NOT NULL, data jsonb NOT NULL);
CREATE TABLE IF NOT EXISTS base_treatments (id text PRIMARY KEY, position integer NOT NULL, data jsonb NOT NULL);
CREATE TABLE IF NOT EXISTS quotas (id text PRIMARY KEY, data jsonb NOT NULL);
-- Small named documents (for example the super console's issue list).
CREATE TABLE IF NOT EXISTS app_state (
  key text PRIMARY KEY,
  data jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
-- Append-only record of who did what. Never updated or deleted by the app.
CREATE TABLE IF NOT EXISTS audit_log (
  id bigserial PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT now(),
  actor_uid text NOT NULL DEFAULT '',
  actor_email text NOT NULL DEFAULT '',
  actor_role text NOT NULL DEFAULT '',
  action text NOT NULL,
  detail jsonb NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS audit_log_at ON audit_log (at DESC);
`;

const newestFirst = (a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
const entries = (object) => Object.entries(object || {});

/** How each part of the state maps to rows, and back. */
const TABLES = [
  {
    name: 'appointments',
    keys: ['id'],
    columns: ['id', 'patient_uid', 'doctor_id', 'branch_id', 'date', 'time', 'status', 'data'],
    rows: (state) =>
      entries(state.appointments).flatMap(([uid, list]) =>
        list.map((a) => ({
          id: a.id, patient_uid: uid, doctor_id: a.doctorId, branch_id: a.branchId || null,
          date: a.date, time: a.time, status: a.status, data: a,
        }))
      ),
    read(state, rows) {
      for (const row of rows) (state.appointments[row.patient_uid] ||= []).push(row.data);
    },
  },
  {
    name: 'documents',
    keys: ['id'],
    columns: ['id', 'patient_uid', 'data'],
    rows: (state) =>
      entries(state.documents).flatMap(([uid, list]) => list.map((d) => ({ id: d.id, patient_uid: uid, data: d }))),
    read(state, rows) {
      for (const row of rows) (state.documents[row.patient_uid] ||= []).push(row.data);
    },
  },
  {
    name: 'medical_records',
    keys: ['patient_uid'],
    columns: ['patient_uid', 'data'],
    rows: (state) => entries(state.medical).map(([uid, data]) => ({ patient_uid: uid, data })),
    read(state, rows) {
      for (const row of rows) state.medical[row.patient_uid] = row.data;
    },
  },
  {
    name: 'doctors',
    keys: ['id'],
    columns: ['id', 'position', 'data'],
    rows: (state) => (state.doctors || []).map((d, position) => ({ id: d.id, position, data: d })),
    read(state, rows) {
      state.doctors = rows.sort((a, b) => a.position - b.position).map((row) => row.data);
    },
  },
  {
    name: 'custom_treatments',
    keys: ['id'],
    columns: ['id', 'data'],
    rows: (state) => (state.customTreatments || []).map((t) => ({ id: t.id, data: t })),
    read(state, rows) {
      state.customTreatments = rows.map((row) => row.data).sort(newestFirst);
    },
  },
  {
    name: 'treatment_overrides',
    keys: ['branch_id', 'treatment_id'],
    columns: ['branch_id', 'treatment_id', 'data'],
    rows: (state) =>
      entries(state.treatmentOverrides).flatMap(([branch, byId]) =>
        entries(byId).map(([id, data]) => ({ branch_id: branch, treatment_id: id, data }))
      ),
    read(state, rows) {
      for (const row of rows) (state.treatmentOverrides[row.branch_id] ||= {})[row.treatment_id] = row.data;
    },
  },
  {
    name: 'removed_treatments',
    keys: ['branch_id', 'treatment_id'],
    columns: ['branch_id', 'treatment_id'],
    rows: (state) =>
      entries(state.removedTreatments).flatMap(([branch, ids]) =>
        [...new Set(ids)].map((id) => ({ branch_id: branch, treatment_id: id }))
      ),
    read(state, rows) {
      for (const row of rows) (state.removedTreatments[row.branch_id] ||= []).push(row.treatment_id);
    },
  },
  {
    name: 'schedule_requests',
    keys: ['id'],
    columns: ['id', 'data'],
    rows: (state) => (state.scheduleRequests || []).map((r) => ({ id: r.id, data: r })),
    read(state, rows) {
      state.scheduleRequests = rows.map((row) => row.data).sort(newestFirst);
    },
  },
  {
    name: 'doctor_logins',
    keys: ['doctor_id'],
    columns: ['doctor_id', 'uid'],
    rows: (state) => entries(state.doctorUids).map(([id, uid]) => ({ doctor_id: id, uid })),
    read(state, rows) {
      for (const row of rows) state.doctorUids[row.doctor_id] = row.uid;
    },
  },
  {
    name: 'manager_logins',
    keys: ['uid'],
    columns: ['uid', 'branch_id'],
    rows: (state) => entries(state.managerUids).map(([uid, branch]) => ({ uid, branch_id: branch })),
    read(state, rows) {
      for (const row of rows) state.managerUids[row.uid] = row.branch_id;
    },
  },
];

/** A list kept in order (branches, base treatments). */
const orderedList = (name, field) => ({
  name,
  keys: ['id'],
  columns: ['id', 'position', 'data'],
  rows: (state) => (state[field] || []).map((item, position) => ({ id: item.id, position, data: item })),
  read(state, rows) {
    state[field] = rows.sort((a, b) => a.position - b.position).map((row) => row.data);
  },
});

TABLES.push(orderedList('branches', 'branches'), orderedList('base_treatments', 'baseTreatments'), {
  name: 'quotas',
  keys: ['id'],
  columns: ['id', 'data'],
  rows: (state) => (state.quotas || []).map((q) => ({ id: q.id, data: q })),
  read(state, rows) {
    state.quotas = rows.map((row) => row.data);
  },
});

const keyOf = (table, row) => JSON.stringify(table.keys.map((k) => row[k]));
const valueOf = (table, row, column) => (column === 'data' ? JSON.stringify(row[column]) : row[column]);

function createPostgresStorage(pool) {
  // What the database currently holds, so a save can write only differences.
  let saved = new Map(TABLES.map((t) => [t.name, new Map()]));

  const remember = (state) =>
    new Map(TABLES.map((t) => [t.name, new Map(t.rows(state).map((row) => [keyOf(t, row), JSON.stringify(row)]))]));

  async function load() {
    const state = {
      appointments: {}, documents: {}, medical: {}, doctors: [], customTreatments: [],
      treatmentOverrides: {}, removedTreatments: {}, scheduleRequests: [], doctorUids: {}, managerUids: {},
      branches: [], baseTreatments: [], quotas: [],
    };
    let total = 0;
    for (const table of TABLES) {
      const { rows } = await pool.query(`SELECT * FROM ${table.name}`);
      total += rows.length;
      table.read(state, rows);
    }
    saved = remember(state);
    return total ? state : null;
  }

  async function save(state) {
    const next = remember(state);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (const table of TABLES) {
        const before = saved.get(table.name);
        const after = next.get(table.name);
        for (const key of before.keys()) {
          if (after.has(key)) continue;
          const where = table.keys.map((k, i) => `${k} = $${i + 1}`).join(' AND ');
          await client.query(`DELETE FROM ${table.name} WHERE ${where}`, JSON.parse(key));
        }
        for (const row of table.rows(state)) {
          const key = keyOf(table, row);
          if (before.get(key) === after.get(key)) continue;
          const placeholders = table.columns.map((_, i) => `$${i + 1}`).join(', ');
          const updates = table.columns.filter((c) => !table.keys.includes(c)).map((c) => `${c} = EXCLUDED.${c}`);
          if (table.name === 'appointments') updates.push('updated_at = now()');
          await client.query(
            `INSERT INTO ${table.name} (${table.columns.join(', ')}) VALUES (${placeholders})
             ON CONFLICT (${table.keys.join(', ')}) ${updates.length ? `DO UPDATE SET ${updates.join(', ')}` : 'DO NOTHING'}`,
            table.columns.map((column) => valueOf(table, row, column))
          );
        }
      }
      await client.query('COMMIT');
      saved = next;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  return {
    kind: 'postgres',
    init: () => pool.query(SCHEMA),
    kv: {
      async get(key) {
        const { rows } = await pool.query('SELECT data FROM app_state WHERE key = $1', [key]);
        return rows.length ? rows[0].data : null;
      },
      async set(key, value) {
        await pool.query(
          'INSERT INTO app_state (key, data) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET data = EXCLUDED.data, updated_at = now()',
          [key, JSON.stringify(value)]
        );
      },
    },
    audit: {
      async add(entry) {
        const { at, actorUid, actorEmail, actorRole, action, ...detail } = entry;
        await pool.query(
          'INSERT INTO audit_log (at, actor_uid, actor_email, actor_role, action, detail) VALUES ($1, $2, $3, $4, $5, $6)',
          [at, actorUid, actorEmail, actorRole, action, JSON.stringify(detail)]
        );
      },
      async list(limit) {
        const { rows } = await pool.query('SELECT * FROM audit_log ORDER BY id DESC LIMIT $1', [limit]);
        return rows.map((r) => ({
          at: r.at.toISOString(), actorUid: r.actor_uid, actorEmail: r.actor_email,
          actorRole: r.actor_role, action: r.action, ...r.detail,
        }));
      },
    },
    load,
    save,
    async getProfile(uid) {
      const { rows } = await pool.query('SELECT data FROM patient_profiles WHERE uid = $1', [uid]);
      return rows[0]?.data || null;
    },
    async deleteProfile(uid) {
      await pool.query('DELETE FROM patient_profiles WHERE uid = $1', [uid]);
    },
    async saveProfile(uid, profile) {
      await pool.query(
        'INSERT INTO patient_profiles (uid, data) VALUES ($1, $2) ON CONFLICT (uid) DO UPDATE SET data = EXCLUDED.data',
        [uid, JSON.stringify(profile)]
      );
    },
  };
}

module.exports = { createPostgresStorage };
