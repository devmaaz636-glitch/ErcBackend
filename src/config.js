require('dotenv').config({ quiet: true });

function int(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${name} must be a positive whole number (got "${raw}").`);
  }
  return value;
}

const config = {
  env: process.env.NODE_ENV || 'development',
  port: int('PORT', 4000),
  // Number of proxy hops in front of the server (0 when the app talks to it directly).
  trustProxy: Number.parseInt(process.env.TRUST_PROXY || '0', 10) || 0,
  // true = admin and super admin must sign in with a second factor (needs MFA turned on in Firebase).
  requireMfa: process.env.REQUIRE_MFA === 'true',
  corsOrigins: (process.env.CORS_ORIGINS || (process.env.NODE_ENV === 'production' ? '' : '*'))
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean),

  redisUrl: process.env.REDIS_URL || '',
  // PostgreSQL for records. Leave empty to keep using Redis.
  databaseUrl: process.env.DATABASE_URL || '',
  otpSecret: process.env.OTP_SECRET || '',

  reset: {
    codeLength: int('RESET_CODE_LENGTH', 6),
    codeTtlSeconds: int('RESET_CODE_TTL_SECONDS', 10 * 60),
    resendCooldownSeconds: int('RESET_RESEND_COOLDOWN_SECONDS', 60),
    maxSendsPerHour: int('RESET_MAX_SENDS_PER_HOUR', 5),
    maxVerifyAttempts: int('RESET_MAX_VERIFY_ATTEMPTS', 5),
    resetTokenTtlSeconds: int('RESET_TOKEN_TTL_SECONDS', 15 * 60),
    maxRequestsPerIpPerHour: int('RESET_MAX_REQUESTS_PER_IP_PER_HOUR', 30),
    maxVerifiesPerIpPerHour: int('RESET_MAX_VERIFIES_PER_IP_PER_HOUR', 60),
  },

  smtp: {
    host: process.env.SMTP_HOST || '',
    port: int('SMTP_PORT', 587),
    secure: process.env.SMTP_SECURE === 'true',
    user: process.env.SMTP_USER || '',
    pass: process.env.SMTP_PASS || '',
    from: process.env.MAIL_FROM || 'Enfield Royal Clinics <no-reply@enfieldroyal.com>',
  },

  firebase: {
    serviceAccountPath:
      process.env.FIREBASE_SERVICE_ACCOUNT_PATH || process.env.GOOGLE_APPLICATION_CREDENTIALS || '',
    serviceAccountJson: process.env.FIREBASE_SERVICE_ACCOUNT_JSON || '',
    // Firebase Storage for pictures and documents. Leave empty to keep using Redis.
    storageBucket: process.env.FIREBASE_STORAGE_BUCKET || '',
  },
};

config.isProduction = config.env === 'production';

/** Settings that must be right before the server may run in production. */
function productionProblems(cfg) {
  if (!cfg.isProduction) return [];
  const problems = [];
  if (!cfg.corsOrigins.length || cfg.corsOrigins.includes('*')) {
    problems.push('CORS_ORIGINS must list the exact web addresses allowed (not empty, not *).');
  }
  if (!cfg.databaseUrl) problems.push('DATABASE_URL is required in production (records must not live in Redis).');
  if (!cfg.smtp.host) problems.push('SMTP_HOST is required in production.');
  if (cfg.otpSecret.length < 32) problems.push('OTP_SECRET must be at least 32 characters in production.');
  return problems;
}


module.exports = config;
module.exports.productionProblems = productionProblems;
