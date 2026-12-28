const fs = require('fs');
const path = require('path');
const { initializeApp, cert, getApps } = require('firebase-admin/app');
const { getAuth } = require('firebase-admin/auth');

function loadServiceAccount({ serviceAccountPath, serviceAccountJson }) {
  if (serviceAccountJson) {
    return JSON.parse(serviceAccountJson);
  }
  if (serviceAccountPath) {
    const fullPath = path.resolve(serviceAccountPath);
    if (!fs.existsSync(fullPath)) {
      throw new Error(`Firebase service account file not found: ${fullPath}`);
    }
    return JSON.parse(fs.readFileSync(fullPath, 'utf8'));
  }
  throw new Error(
    'Firebase Admin credentials missing. Set FIREBASE_SERVICE_ACCOUNT_PATH (or FIREBASE_SERVICE_ACCOUNT_JSON).'
  );
}

const TEST_DOCTOR_EMAIL = 'ercdoctor@gmail.com';

function normalizeRole(value) {
  const role = String(value || '').trim().toLowerCase().replace(/[-\s]+/g, '_');
  if (role === 'super_admin' || role === 'superadmin') {
    return 'super_admin';
  }
  if (role === 'admin' || role === 'regional_admin' || role === 'regionaladmin') {
    return 'admin';
  }
  if (role === 'clinic_manager' || role === 'clinicmanager' || role === 'manager') {
    return 'clinic_manager';
  }
  if (role === 'doctor' || role === 'clinic_doctor' || role === 'physician') {
    return 'doctor';
  }
  if (role === 'patient' || role === 'clinic_patient') {
    return 'patient';
  }
  // Keep unknown roles empty so requireRole(...) stays strict for staff routes.
  return '';
}

// Firebase Auth stays the source of truth for accounts and passwords.
function createFirebaseUsers(firebaseConfig) {
  const app = getApps()[0] || initializeApp({ credential: cert(loadServiceAccount(firebaseConfig)) });
  const auth = getAuth(app);
  const PATIENT_RECHECK_MS = 60 * 1000;
  const patientChecked = new Map(); // uid -> when the account was last confirmed
  const STAFF_CACHE_MS = 60 * 1000;
  let staffCache = null; // { at, all } - see listStaff

  return {
    async findByEmail(email) {
      try {
        const user = await auth.getUserByEmail(email);
        return user.disabled ? null : { uid: user.uid, email: user.email };
      } catch (error) {
        if (error?.code === 'auth/user-not-found') return null;
        throw error;
      }
    },
    async setPassword(uid, password) {
      await auth.updateUser(uid, { password });
      // Sign the account out of every other device.
      await auth.revokeRefreshTokens(uid);
      patientChecked.delete(uid); // the next request re-checks, so old sessions stop at once
    },
    async getUserEmail(uid) {
      const user = await auth.getUser(uid);
      return user.disabled ? null : user.email || null;
    },
    async verifyIdToken(idToken) {
      let decoded = await auth.verifyIdToken(idToken);
      // Staff access must end as soon as an admin disables or moves the account.
      const staffRole = normalizeRole(decoded.role);
      if (staffRole && staffRole !== 'patient') {
        decoded = await auth.verifyIdToken(idToken, true);
      } else {
        // Patients: confirm the account still exists and is enabled, at most once
        // a minute per person, so a deleted or disabled account stops working quickly.
        const last = patientChecked.get(decoded.uid) || 0;
        if (Date.now() - last > PATIENT_RECHECK_MS) {
          const account = await auth.getUser(decoded.uid);
          if (account.disabled) throw new Error('Account disabled.');
          // A password reset or "sign out everywhere" revokes older sessions.
          const validAfter = Date.parse(account.tokensValidAfterTime || '');
          if (Number.isFinite(validAfter) && (decoded.iat || 0) * 1000 < validAfter) {
            patientChecked.delete(decoded.uid);
            throw new Error('Session revoked.');
          }
          if (patientChecked.size > 5000) patientChecked.clear();
          patientChecked.set(decoded.uid, Date.now());
        }
      }
      const email = String(decoded.email || '').trim().toLowerCase();
      let role = normalizeRole(decoded.role || decoded['https://enfieldroyalclinic.com/role']);
      let branchId = decoded.branchId || decoded.clinicId || null;
      let region = decoded.region || null;
      let name = decoded.name || decoded.displayName || '';

      // Test doctor account: give it the doctor role even before claims are set.
      // Never in production: anyone could register that address and gain doctor access.
      if (!role && email === TEST_DOCTOR_EMAIL && process.env.NODE_ENV !== 'production') {
        role = 'doctor';
      }
      // Only the development test doctor may omit a branch; real doctor accounts always carry one.
      if (role === 'doctor' && !branchId && email === TEST_DOCTOR_EMAIL && process.env.NODE_ENV !== 'production') {
        branchId = 'br-dubai';
        region = region || 'UAE';
      }

      return {
        uid: decoded.uid,
        email: decoded.email || '',
        role,
        clinicId: decoded.clinicId || decoded.branchId || branchId,
        branchId,
        region,
        name,
        doctorId: decoded.doctorId || null,
        // When the person last typed their password (seconds).
        authTime: decoded.auth_time || 0,
        emailVerified: decoded.email_verified,
        // Signed in with a second factor (Firebase multi-factor authentication).
        mfa: Boolean(decoded.firebase?.sign_in_second_factor),
      };
    },
    /**
     * Accounts holding a staff role, for the admin's directory. Firebase has no
     * "list by role", so the whole account list is scanned once and kept for a
     * minute; every change made through this module clears it.
     */
    async listStaff(role) {
      if (!staffCache || Date.now() - staffCache.at > STAFF_CACHE_MS) {
        const all = [];
        let pageToken;
        do {
          const page = await auth.listUsers(1000, pageToken);
          for (const user of page.users) {
            const userRole = normalizeRole(user.customClaims?.role);
            if (!userRole || userRole === 'patient') continue;
            all.push({
              role: userRole,
              uid: user.uid,
              name: user.displayName || user.email,
              email: user.email,
              branchId: user.customClaims?.branchId || user.customClaims?.clinicId || null,
              disabled: Boolean(user.disabled),
              doctorId: user.customClaims?.doctorId || null,
              lastSignIn: user.metadata?.lastSignInTime || null,
            });
          }
          pageToken = page.pageToken;
        } while (pageToken);
        staffCache = { at: Date.now(), all };
      }
      return staffCache.all
        .filter((person) => person.role === role)
        .map(({ role: _role, ...person }) => person)
        .sort((x, y) => String(x.name).localeCompare(String(y.name)));
    },
    /** A new account only: existing people are never silently given staff access. */
    async createStaff({ email, name, claims }) {
      staffCache = null;
      try {
        await auth.getUserByEmail(email);
        const error = new Error('An account with this email already exists.');
        error.code = 'EMAIL_EXISTS';
        throw error;
      } catch (error) {
        if (error.code !== 'auth/user-not-found') throw error;
      }
      const user = await auth.createUser({ email, displayName: name });
      await auth.setCustomUserClaims(user.uid, claims);
      staffCache = null;
      return { uid: user.uid, name, email, branchId: claims.branchId, disabled: false, lastSignIn: null };
    },
    createManager({ email, name, branchId, region }) {
      return this.createStaff({ email, name, claims: { role: 'clinic_manager', branchId, clinicId: branchId, region } });
    },
    createAdmin({ email, name }) {
      return this.createStaff({ email, name, claims: { role: 'admin' } });
    },
    createSuper({ email, name }) {
      return this.createStaff({ email, name, claims: { role: 'super_admin' } });
    },
    async setName(uid, name) {
      staffCache = null;
      await auth.updateUser(uid, { displayName: name });
    },
    createDoctor({ email, name, doctorId, branchId, region }) {
      return this.createStaff({
        email,
        name,
        claims: { role: 'doctor', doctorId, branchId, clinicId: branchId, region },
      });
    },
    async deleteUser(uid) {
      staffCache = null;
      patientChecked.delete(uid); // the next request re-checks and finds the account gone
      // The app also keeps a copy of the profile in Firestore: users/{uid}.
      try {
        const { getFirestore } = require('firebase-admin/firestore');
        // The project's database is named "default" (not the standard "(default)").
        await getFirestore(app, process.env.FIRESTORE_DATABASE_ID || 'default').collection('users').doc(uid).delete();
      } catch (error) {
        // A project without Firestore has no copy to remove.
        const absent = error?.code === 5 || /SERVICE_DISABLED|has not been used/.test(String(error?.message));
        if (!absent) throw error;
      }
      try {
        await auth.deleteUser(uid);
      } catch (error) {
        if (error?.code !== 'auth/user-not-found') throw error;
      }
    },
    async setManagerBranch(uid, branchId, region) {
      staffCache = null;
      const record = await auth.getUser(uid);
      await auth.setCustomUserClaims(uid, { ...(record.customClaims || {}), branchId, clinicId: branchId, region });
      await auth.revokeRefreshTokens(uid);
    },
    async setDisabled(uid, disabled) {
      staffCache = null;
      await auth.updateUser(uid, { disabled });
      if (disabled) await auth.revokeRefreshTokens(uid);
    },
    passwordSetupLink: (email) => auth.generatePasswordResetLink(email),
    emailVerificationLink: (email) => auth.generateEmailVerificationLink(email),
    /**
     * Called after a first-time Google sign-in. Accounts that already have a
     * role (staff or patient) keep it untouched; a brand-new account becomes a
     * patient. Staff addresses can never become patients this way.
     */
    async ensurePatientRole(uid) {
      const record = await auth.getUser(uid);
      const existing = normalizeRole(record.customClaims?.role);
      if (existing) return { role: existing, created: false };
      const email = String(record.email || '').trim().toLowerCase();
      if (email === TEST_DOCTOR_EMAIL) {
        const error = new Error('This email is registered for staff access.');
        error.code = 'EMAIL_STAFF';
        throw error;
      }
      await auth.setCustomUserClaims(uid, { ...(record.customClaims || {}), role: 'patient' });
      return { role: 'patient', created: true };
    },
    /**
     * Public patient self-registration only.
     * Staff (admin / clinic_manager / doctor) cannot be created through this path.
     */
    async createPatientAccount({ email, password, fullName }) {
      const normalizedEmail = String(email || '').trim().toLowerCase();
      const nextPassword = String(password || '');
      const name = String(fullName || '').trim();

      if (!normalizedEmail || normalizedEmail.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
        const error = new Error('Enter a valid email address.');
        error.code = 'INVALID_EMAIL';
        throw error;
      }
      if (name.length < 2 || name.length > 120) {
        const error = new Error(name.length < 2 ? 'Enter your full name.' : 'Name is too long.');
        error.code = 'INVALID_NAME';
        throw error;
      }
      if (nextPassword.length < 8 || nextPassword.length > 128 || !/[A-Za-z]/.test(nextPassword) || !/\d/.test(nextPassword)) {
        const error = new Error('Use at least 8 characters with a letter and a number.');
        error.code = 'WEAK_PASSWORD';
        throw error;
      }

      try {
        const existing = await auth.getUserByEmail(normalizedEmail);
        const existingRole = normalizeRole(existing.customClaims?.role);
        if (existingRole && existingRole !== 'patient') {
          const error = new Error(
            'This email is already registered for staff access. Sign in instead.'
          );
          error.code = 'EMAIL_STAFF';
          throw error;
        }
        const error = new Error('An account with this email already exists. Sign in instead.');
        error.code = 'EMAIL_EXISTS';
        throw error;
      } catch (error) {
        if (error?.code && error.code !== 'auth/user-not-found') throw error;
      }

      const user = await auth.createUser({
        email: normalizedEmail,
        password: nextPassword,
        displayName: name,
        emailVerified: false,
        disabled: false,
      });

      await auth.setCustomUserClaims(user.uid, {
        role: 'patient',
      });

      const customToken = await auth.createCustomToken(user.uid, {
        role: 'patient',
      });

      return {
        customToken,
        uid: user.uid,
        email: normalizedEmail,
        name,
        role: 'patient',
      };
    },

  };
}

module.exports = { createFirebaseUsers, loadServiceAccount, normalizeRole };
