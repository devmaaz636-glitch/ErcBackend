/**
 * Create (or re-role) a staff account. No password is set here or stored in
 * code: the script prints a one-time link where the person chooses their own.
 *
 * Usage:
 *   npm run create-staff -- <email> <super_admin|admin|clinic_manager|doctor> [branchId] ["Full Name"]
 */
const { initializeApp, cert, getApps } = require('firebase-admin/app');
const { getAuth } = require('firebase-admin/auth');
const config = require('../src/config');
const { loadServiceAccount } = require('../src/users');

const [email, role, branchId, name] = process.argv.slice(2);
const ROLES = new Set(['super_admin', 'admin', 'clinic_manager', 'doctor']);

if (!email || !ROLES.has(role) || (!['admin', 'super_admin'].includes(role) && !branchId)) {
  console.error('Usage: npm run create-staff -- <email> <super_admin|admin|clinic_manager|doctor> [branchId] ["Full Name"]');
  process.exit(1);
}

async function main() {
  const app = getApps()[0] || initializeApp({ credential: cert(loadServiceAccount(config.firebase)) });
  const auth = getAuth(app);
  let user;
  try {
    user = await auth.getUserByEmail(email);
  } catch (error) {
    if (error.code !== 'auth/user-not-found') throw error;
    user = await auth.createUser({ email, displayName: name || undefined });
  }
  const branch = ['admin', 'super_admin'].includes(role) ? null : branchId;
  await auth.setCustomUserClaims(user.uid, { ...(user.customClaims || {}), role, branchId: branch, clinicId: branch });
  const link = await auth.generatePasswordResetLink(email);
  console.log(`${email} is now ${role}${branch ? ` at ${branch}` : ''}.`);
  console.log('Send this one-time link to that person only, so they can set their password:');
  console.log(link);
}

main().catch((error) => {
  console.error(`[create-staff] ${error.message}`);
  process.exit(1);
});
