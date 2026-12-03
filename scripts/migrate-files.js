/**
 * Copy pictures and patient documents from Redis into Firebase Storage.
 * Redis is left untouched. Safe to run again.
 *
 * Usage: set FIREBASE_STORAGE_BUCKET in .env, then `npm run migrate:files`.
 */
const config = require('../src/config');
const { createRedis } = require('../src/redis');
const { createBucketFileStore, openFirebaseBucket, KINDS } = require('../src/storage/fileStore');

function contentType(buffer) {
  if (buffer[0] === 0xff && buffer[1] === 0xd8) return 'image/jpeg';
  if (buffer.slice(0, 4).toString('hex') === '89504e47') return 'image/png';
  if (buffer.slice(0, 4).toString() === 'RIFF') return 'image/webp';
  if (buffer.slice(0, 4).toString() === '%PDF') return 'application/pdf';
  return 'application/octet-stream';
}

async function migrateFiles({ redis, target, log = console.log }) {
  const totals = {};
  for (const [kind, { redisPrefix }] of Object.entries(KINDS)) {
    let cursor = '0';
    const ids = new Set();
    do {
      const [next, keys] = await redis.scan(cursor, 'MATCH', `${redisPrefix}*`, 'COUNT', 100);
      keys.forEach((key) => ids.add(key.slice(redisPrefix.length)));
      cursor = next;
    } while (cursor !== '0');

    for (const id of ids) {
      const data = await redis.get(`${redisPrefix}${id}`);
      if (data) await target.put(kind, id, data, contentType(Buffer.from(data, 'base64')));
    }
    totals[kind] = ids.size;
    log(`${kind}: ${ids.size} file(s) copied`);
  }
  return totals;
}

async function main() {
  if (!config.firebase.storageBucket) throw new Error('Set FIREBASE_STORAGE_BUCKET in .env first.');
  const redis = createRedis(config.redisUrl);
  try {
    const target = createBucketFileStore(await openFirebaseBucket(config.firebase));
    await migrateFiles({ redis, target });
    console.log('Done. Restart the backend; Redis copies were kept.');
  } finally {
    await redis.quit();
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`[migrate:files] ${error.message}`);
    process.exit(1);
  });
}

module.exports = { migrateFiles };
