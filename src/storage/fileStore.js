/**
 * Uploaded files: doctor/treatment pictures and patient documents.
 * Redis is the default; Firebase Storage is used when a bucket is configured.
 * Both take and return base64, so the routes do not care which one is active.
 */
const KINDS = {
  image: { redisPrefix: 'image:', folder: 'images/' },
  document: { redisPrefix: 'patient-doc:', folder: 'documents/' },
};

function createRedisFileStore(redis) {
  const key = (kind, id) => `${KINDS[kind].redisPrefix}${id}`;
  return {
    kind: 'redis',
    put: async (kind, id, base64) => {
      await redis.set(key(kind, id), base64);
    },
    get: async (kind, id) => redis.get(key(kind, id)),
    remove: async (kind, id) => {
      await redis.del(key(kind, id));
    },
  };
}

/**
 * Files in the same PostgreSQL database as the records: backed up together and
 * no extra service. `fallback` still serves files saved in Redis before the move.
 */
function createPostgresFileStore(pool, fallback) {
  return {
    kind: 'postgres',
    init: () =>
      pool.query(`CREATE TABLE IF NOT EXISTS files (
        kind text NOT NULL, id text NOT NULL, content_type text NOT NULL DEFAULT '',
        data bytea NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (kind, id))`),
    put: async (kind, id, base64, contentType) => {
      await pool.query(
        `INSERT INTO files (kind, id, content_type, data) VALUES ($1, $2, $3, $4)
         ON CONFLICT (kind, id) DO UPDATE SET content_type = EXCLUDED.content_type, data = EXCLUDED.data`,
        [kind, id, contentType || '', Buffer.from(base64, 'base64')]
      );
    },
    get: async (kind, id) => {
      const { rows } = await pool.query('SELECT data FROM files WHERE kind = $1 AND id = $2', [kind, id]);
      if (rows.length) return rows[0].data.toString('base64');
      return fallback ? fallback.get(kind, id) : null;
    },
    remove: async (kind, id) => {
      await pool.query('DELETE FROM files WHERE kind = $1 AND id = $2', [kind, id]);
      await fallback?.remove(kind, id);
    },
  };
}

/**
 * `bucket` is a Firebase Admin (Google Cloud Storage) bucket. The Admin SDK is
 * the only client: keep the bucket's security rules closed to everyone else.
 * `fallback` still serves files saved before the move.
 */
function createBucketFileStore(bucket, fallback) {
  const object = (kind, id) => bucket.file(`${KINDS[kind].folder}${id}`);
  const missing = (error) => Number(error?.code) === 404;
  return {
    kind: 'firebase',
    put: async (kind, id, base64, contentType) => {
      await object(kind, id).save(Buffer.from(base64, 'base64'), {
        resumable: false,
        contentType: contentType || 'application/octet-stream',
      });
    },
    get: async (kind, id) => {
      try {
        const [buffer] = await object(kind, id).download();
        return buffer.toString('base64');
      } catch (error) {
        if (!missing(error)) throw error;
        return fallback ? fallback.get(kind, id) : null;
      }
    },
    remove: async (kind, id) => {
      try {
        await object(kind, id).delete();
      } catch (error) {
        if (!missing(error)) throw error;
      }
      await fallback?.remove(kind, id);
    },
  };
}

/** Open the configured bucket, failing loudly if it cannot be used. */
async function openFirebaseBucket(firebaseConfig) {
  const { initializeApp, cert, getApps } = require('firebase-admin/app');
  const { getStorage } = require('firebase-admin/storage');
  const { loadServiceAccount } = require('../users');
  const app = getApps()[0] || initializeApp({ credential: cert(loadServiceAccount(firebaseConfig)) });
  const bucket = getStorage(app).bucket(firebaseConfig.storageBucket);
  const [exists] = await bucket.exists();
  if (!exists) {
    throw new Error(`Firebase Storage bucket "${firebaseConfig.storageBucket}" was not found.`);
  }
  return bucket;
}

async function createFileStore({ config, redis, storage }) {
  const fromRedis = createRedisFileStore(redis);
  if (!config.firebase.storageBucket) {
    if (storage?.pool) {
      const store = createPostgresFileStore(storage.pool, fromRedis);
      await store.init();
      return store;
    }
    return fromRedis;
  }
  return createBucketFileStore(await openFirebaseBucket(config.firebase), fromRedis);
}

module.exports = { createFileStore, createRedisFileStore, createPostgresFileStore, createBucketFileStore, openFirebaseBucket, KINDS };
