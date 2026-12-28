const { createRedisStorage } = require('./redisStorage');
const { createPostgresStorage } = require('./postgresStorage');

// Arbitrary fixed number identifying "one ERC API per database".
const SINGLE_INSTANCE_LOCK = 724_100_001;

async function connectPostgres(url) {
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: url, max: 5, connectionTimeoutMillis: 10000 });
  pool.on('error', (error) => console.error(`[postgres] ${error.message}`));
  // All clinic data is held in this process's memory, so two API processes on one
  // database would overwrite each other's changes. A session lock, kept for as
  // long as this process lives, makes the second one refuse to start.
  const lock = await pool.connect();
  try {
    const { rows } = await lock.query('SELECT pg_try_advisory_lock($1) AS ok', [SINGLE_INSTANCE_LOCK]);
    if (!rows[0].ok) {
      throw new Error('Another API instance is already using this database. Run only one instance.');
    }
  } catch (error) {
    lock.release(true);
    await pool.end();
    throw error;
  }
  const storage = createPostgresStorage(pool);
  storage.pool = pool;
  try {
    await storage.init();
  } catch (error) {
    lock.release(true);
    await pool.end();
    throw error;
  }
  storage.close = async () => {
    lock.release(true); // closing the connection frees the lock
    await pool.end();
  };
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
