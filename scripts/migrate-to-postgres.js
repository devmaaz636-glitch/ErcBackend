/**
 * Copy existing records from Redis into PostgreSQL. Redis is only read, so you
 * can go back by removing DATABASE_URL. Stop the backend before running this.
 *
 * Usage: npm run migrate:postgres
 */
const config = require('../src/config');
const { createRedis } = require('../src/redis');
const { createRedisStorage } = require('../src/storage/redisStorage');
const { connectPostgres } = require('../src/storage');

async function migrate({ redis, target, log = console.log }) {
  const source = createRedisStorage(redis);
  if (await target.load()) throw new Error('The database already has records. Nothing was changed.');

  const state = await source.load();
  if (state) await target.save(state);

  let profiles = 0;
  let cursor = '0';
  do {
    const [next, keys] = await redis.scan(cursor, 'MATCH', 'patient-profile:*', 'COUNT', 200);
    cursor = next;
    for (const key of keys) {
      const uid = key.slice(key.indexOf('patient-profile:') + 'patient-profile:'.length);
      const profile = await source.getProfile(uid);
      if (profile) {
        await target.saveProfile(uid, profile);
        profiles += 1;
      }
    }
  } while (cursor !== '0');

  const count = (object) => Object.values(object || {}).reduce((sum, list) => sum + list.length, 0);
  const copied = (await target.load()) || {};
  const summary = {
    appointments: [count(state?.appointments), count(copied.appointments)],
    documents: [count(state?.documents), count(copied.documents)],
    medicalRecords: [Object.keys(state?.medical || {}).length, Object.keys(copied.medical || {}).length],
  };
  for (const [name, [from, to]] of Object.entries(summary)) {
    log(`${name}: ${from} in Redis, ${to} in PostgreSQL`);
    if (from !== to) throw new Error(`Counts differ for ${name}. Keep using Redis and check the data.`);
  }
  log(`patient profiles copied: ${profiles}`);
}

async function main() {
  if (!config.databaseUrl) throw new Error('Set DATABASE_URL in .env first.');
  const redis = createRedis(config.redisUrl);
  const target = await connectPostgres(config.databaseUrl);
  try {
    await migrate({ redis, target });
    console.log('Done. Start the backend; it will now use PostgreSQL.');
  } finally {
    await target.close();
    await redis.quit();
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`[migrate] ${error.message}`);
    process.exit(1);
  });
}

module.exports = { migrate };
