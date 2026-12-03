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

async function createFileStore({ config, redis }) {
  const fromRedis = createRedisFileStore(redis);
  if (!config.firebase.storageBucket) return fromRedis;
  return createBucketFileStore(await openFirebaseBucket(config.firebase), fromRedis);
}

module.exports = { createFileStore, createRedisFileStore, createBucketFileStore, openFirebaseBucket, KINDS };
