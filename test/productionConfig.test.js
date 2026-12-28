const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { productionProblems } = require('../src/config');

const good = {
  isProduction: true,
  corsOrigins: ['https://admin.example.com'],
  databaseUrl: 'postgres://example',
  smtp: { host: 'mail.example.com' },
  otpSecret: 'x'.repeat(40),
};

describe('production start-up checks', () => {
  it('accepts a complete production setup', () => {
    assert.deepEqual(productionProblems(good), []);
  });
  it('does not apply outside production', () => {
    assert.deepEqual(productionProblems({ ...good, isProduction: false, corsOrigins: ['*'], databaseUrl: '' }), []);
  });
  it('rejects open or missing CORS, missing database, mail and short secret', () => {
    assert.equal(productionProblems({ ...good, corsOrigins: [] }).length, 1);
    assert.equal(productionProblems({ ...good, corsOrigins: ['*'] }).length, 1);
    assert.equal(productionProblems({ ...good, databaseUrl: '' }).length, 1);
    assert.equal(productionProblems({ ...good, smtp: { host: '' } }).length, 1);
    assert.equal(productionProblems({ ...good, otpSecret: 'short' }).length, 1);
  });
});

describe('log masking', () => {
  const { maskEmail } = require('../src/passwordReset');
  it('hides most of an email address', () => {
    assert.equal(maskEmail('debra.holt@example.com'), 'de***@example.com');
    assert.equal(maskEmail('a@b.co'), 'a***@b.co');
    assert.equal(maskEmail(''), '***@');
  });
});
