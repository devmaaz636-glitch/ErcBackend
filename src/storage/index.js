const { createRedisStorage } = require('./redisStorage');
const { createPostgresStorage } = require('./postgresStorage');

async function connectPostgres(url) {
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: url, max: 5, connectionTimeoutMillis: 10000 });
  pool.on('error', (error) => console.error(`[postgres] ${error.message}`));
  const storage = createPostgresStorage(pool);
  await storage.init();
  storage.close = () => pool.end();
  return storage;
}

/** PostgreSQL when DATABASE_URL is set, otherwise Redis as before. */
async function createStorage({ config, redis }) {
  const fromRedis = createRedisStorage(redis);
  if (!config.databaseUrl) return fromRedis;
  const storage = await connectPostgres(config.databaseUrl);
  // Never start an empty database over existing data by accident.
  if (!(await storage.load()) && (await fromRedis.load())) {
    await storage.close();
    throw new Error('The database is empty but Redis holds data. Run "npm run migrate:postgres" first.');
  }
  return storage;
}

module.exports = { createStorage, connectPostgres };
