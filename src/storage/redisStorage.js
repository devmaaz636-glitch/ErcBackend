/**
 * Default storage: one JSON snapshot in Redis, patient profiles as their own keys.
 * Used until DATABASE_URL points at PostgreSQL.
 */
const SNAPSHOT_KEY = 'patient-portal:v1';
const profileKey = (uid) => `patient-profile:${uid}`;

function createRedisStorage(redis) {
  return {
    kind: 'redis',
    async load() {
      if (!redis || typeof redis.get !== 'function') return null;
      const raw = await redis.get(SNAPSHOT_KEY);
      return raw ? JSON.parse(raw) : null;
    },
    async save(state) {
      if (!redis || typeof redis.set !== 'function') return;
      await redis.set(SNAPSHOT_KEY, JSON.stringify(state));
    },
    async getProfile(uid) {
      const raw = await redis.get(profileKey(uid));
      return raw ? JSON.parse(raw) : null;
    },
    async deleteProfile(uid) {
      await redis.del(profileKey(uid));
    },
    async saveProfile(uid, profile) {
      await redis.set(profileKey(uid), JSON.stringify(profile));
    },
  };
}

module.exports = { createRedisStorage, SNAPSHOT_KEY };
