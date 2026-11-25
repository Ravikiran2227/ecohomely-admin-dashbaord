/**
 * Migrate admin accounts from plaintext Firestore passwords to Firebase Auth.
 *
 * RUN FROM ANYWHERE — no npm dependencies, no Application Default Credentials.
 * It uses the token from `gcloud auth print-access-token`, which already works.
 *
 *   PowerShell:
 *     $env:GOOGLE_OAUTH_ACCESS_TOKEN = (gcloud auth print-access-token)
 *     node scripts/migrate-admins.mjs --project ecohomely-dev-4e198
 *
 *   To apply:
 *     node scripts/migrate-admins.mjs --project ecohomely-dev-4e198 --apply
 *
 * WHY REST AND NOT firebase-admin
 * The Admin SDK's Firestore client refuses a bare access token — it demands a
 * certificate or ADC. `gcloud auth application-default login` opens a browser
 * flow that fails on locked-down machines (blocked localhost callback → CSRF
 * state mismatch). The REST APIs accept the ordinary gcloud token, so this
 * needs no second login and no service-account key on disk.
 *
 * WHY A SCRIPT AT ALL
 * Custom claims cannot be set from the Firebase console. They are what
 * security/firestore.rules.target tests with isAdmin() and what
 * functions/middleware/adminAuth.js reads. Without them an account exists but
 * is indistinguishable from a customer.
 *
 * WHAT IT DELIBERATELY DOES NOT DO
 *   - does NOT delete the plaintext `password` field — until every admin has
 *     signed in once, that field is the only way back in
 *   - does NOT set or print passwords — each admin gets a single-use reset
 *     link and chooses their own, so no credential passes through this script
 *   - refuses production without an explicit flag
 *
 * Dry run by default. Safe to run twice: existing accounts are updated.
 */

import { writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
const projectId = args[args.indexOf('--project') + 1];
const TOKEN = process.env.GOOGLE_OAUTH_ACCESS_TOKEN;

if (!projectId || projectId.startsWith('--')) {
  console.error('Usage: node scripts/migrate-admins.mjs --project <projectId> [--apply]');
  console.error('First:  $env:GOOGLE_OAUTH_ACCESS_TOKEN = (gcloud auth print-access-token)');
  process.exit(1);
}

if (!TOKEN) {
  console.error('GOOGLE_OAUTH_ACCESS_TOKEN is not set.');
  console.error('PowerShell:  $env:GOOGLE_OAUTH_ACCESS_TOKEN = (gcloud auth print-access-token)');
  process.exit(1);
}

// Creating real accounts on production by accident would be hard to undo.
if (projectId === 'ecohomely-app' && !args.includes('--i-mean-production')) {
  console.error('Refusing to touch production without --i-mean-production');
  process.exit(1);
}

const FS = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents`;
const IDP = `https://identitytoolkit.googleapis.com/v1/projects/${projectId}`;

async function api(url, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: {
      authorization: `Bearer ${TOKEN}`,
      'content-type': 'application/json',
      // Identity Toolkit refuses user credentials without a quota project.
      // Service accounts carry one implicitly; a gcloud user token does not,
      // so it has to be named explicitly or every call 403s.
      'x-goog-user-project': projectId,
      ...(options.headers ?? {}),
    },
  });
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = null; }
  if (!res.ok) {
    const message = body?.error?.message ?? `HTTP ${res.status}`;
    const error = new Error(message);
    error.status = res.status;
    throw error;
  }
  return body;
}

/** Firestore REST wraps every value in a type tag. Unwrap the ones we read. */
function unwrap(value) {
  if (!value || typeof value !== 'object') return undefined;
  if ('stringValue' in value) return value.stringValue;
  if ('booleanValue' in value) return value.booleanValue;
  if ('integerValue' in value) return Number(value.integerValue);
  if ('doubleValue' in value) return value.doubleValue;
  if ('nullValue' in value) return null;
  if ('arrayValue' in value) return (value.arrayValue.values ?? []).map(unwrap);
  if ('mapValue' in value) {
    return Object.fromEntries(
      Object.entries(value.mapValue.fields ?? {}).map(([k, v]) => [k, unwrap(v)]),
    );
  }
  return undefined;
}

/** Collection → role, mirroring dashbord/src/services/adminAuth.js. */
const SOURCES = [
  { collection: 'admins', role: 'super_admin' },
  { collection: 'managers', role: 'admin' },
  { collection: 'sub_managers', role: 'sub_admin' },
  { collection: 'adminUsers', role: 'admin' },
];

function claimsFor(role, data) {
  const claims = { role };
  if (role === 'super_admin') { claims.admin = true; claims.superAdmin = true; }
  if (role === 'admin') claims.admin = true;
  // Area/city scoping from config/rbac.js. Capped: custom claims have a
  // 1000-byte limit and a scoped admin has the most of them.
  if (Array.isArray(data.areas) && data.areas.length) claims.areas = data.areas.slice(0, 20);
  if (Array.isArray(data.cities) && data.cities.length) claims.cities = data.cities.slice(0, 20);
  return claims;
}

function emailFor(data) {
  const raw = String(data.email ?? data.username ?? '').trim().toLowerCase();
  // Firebase Auth needs a real address. Inventing one gives an account nobody
  // can receive a reset link for, so flag it instead.
  return raw.includes('@') ? raw : null;
}

const summary = { created: 0, updated: 0, skipped: [], links: [], noEmail: 0 };

console.log(`project: ${projectId}`);
console.log(APPLY ? 'mode: APPLY — this will create accounts\n' : 'mode: DRY RUN — nothing will change\n');

for (const { collection, role } of SOURCES) {
  let page;
  try {
    page = await api(`${FS}/${collection}?pageSize=300`);
  } catch (error) {
    console.log(`${collection}: not readable (${error.message}) — skipped`);
    continue;
  }

  const docs = page?.documents ?? [];
  console.log(`${collection} — ${docs.length} document(s), role "${role}"`);

  for (const doc of docs) {
    const id = doc.name.split('/').pop();
    const data = Object.fromEntries(
      Object.entries(doc.fields ?? {}).map(([k, v]) => [k, unwrap(v)]),
    );
    const label = data.username ?? data.userName ?? data.name ?? id;
    const email = emailFor(data);
    const hasPlaintextPassword = typeof data.password === 'string' && data.password.length > 0;

    if (!email) {
      summary.noEmail += 1;
      summary.skipped.push(`${collection}/${id} (${label})`);
      console.log(`  SKIP  ${label} — no email address on the document`);
      continue;
    }

    const claims = claimsFor(role, data);

    if (!APPLY) {
      console.log(
        `  DRY   ${email}  claims=${JSON.stringify(claims)}` +
        (hasPlaintextPassword ? '  [has plaintext password]' : ''),
      );
      continue;
    }

    try {
      let localId;
      const found = await api(`${IDP}/accounts:lookup`, {
        method: 'POST',
        body: JSON.stringify({ email: [email] }),
      });

      if (found?.users?.length) {
        localId = found.users[0].localId;
        summary.updated += 1;
      } else {
        const created = await api(`${IDP}/accounts`, {
          method: 'POST',
          body: JSON.stringify({
            email,
            displayName: String(data.name ?? label),
            emailVerified: false,
            // No password: the admin sets their own from the reset link, so no
            // credential passes through this script or your shell history.
          }),
        });
        localId = created.localId;
        summary.created += 1;
      }

      // customAttributes is a JSON STRING, not an object. Sending an object
      // silently stores nothing and the rules then see no claims at all.
      await api(`${IDP}/accounts:update`, {
        method: 'POST',
        body: JSON.stringify({ localId, customAttributes: JSON.stringify(claims) }),
      });

      // Link the Firestore document to the account. updateMask means only
      // these two fields are touched — password is left exactly as it is.
      await api(
        `${FS}/${collection}/${id}?updateMask.fieldPaths=authUid&updateMask.fieldPaths=authMigratedAt`,
        {
          method: 'PATCH',
          body: JSON.stringify({
            fields: {
              authUid: { stringValue: localId },
              authMigratedAt: { stringValue: new Date().toISOString() },
            },
          }),
        },
      );

      const oob = await api(`${IDP}/accounts:sendOobCode`, {
        method: 'POST',
        body: JSON.stringify({ requestType: 'PASSWORD_RESET', email, returnOobLink: true }),
      });

      summary.links.push({ email, link: oob?.oobLink ?? '(no link returned)' });
      console.log(`  OK    ${email}  uid=${localId}  claims=${JSON.stringify(claims)}`);
    } catch (error) {
      summary.skipped.push(`${collection}/${id} (${email}) — ${error.message}`);
      console.log(`  FAIL  ${email} — ${error.message}`);
    }
  }
  console.log('');
}

console.log('='.repeat(60));
if (!APPLY) {
  console.log('DRY RUN — nothing was changed.');
  if (summary.noEmail) {
    console.log(`\n${summary.noEmail} document(s) have no email address:`);
    summary.skipped.forEach((s) => console.log('  -', s));
    console.log('Add an email to those documents first, or they cannot get an account.');
  }
  console.log('\nRe-run with --apply when the list looks right.');
} else {
  console.log(`created ${summary.created}, updated ${summary.updated}`);
  if (summary.skipped.length) {
    console.log('\nNot migrated:');
    summary.skipped.forEach((s) => console.log('  -', s));
  }
  if (summary.links.length) {
    // Links go to a FILE, never to stdout. A password-reset link is a
    // credential: printing it puts it in terminal scrollback, in any CI log,
    // and in any transcript of this session. The file is gitignored.
    const outFile = `admin-reset-links.${projectId}.txt`;
    const body = summary.links
      .map(({ email, link }) => [email, link, ''].join('\n'))
      .join('\n');
    writeFileSync(outFile,
      [
        `Password reset links — ${projectId} — ${new Date().toISOString()}`,
        'Each is single-use and expires. Send each admin THEIR OWN link, privately.',
        'DELETE THIS FILE once they are sent.',
        '',
        body,
      ].join('\n'), 'utf8');
    console.log(`\n${summary.links.length} reset link(s) written to ${outFile}`);
    console.log('Send each admin their own, privately. Delete the file afterwards.');
    summary.links.forEach(({ email }) => console.log('  -', email));
  }
}
console.log('NEXT: every admin signs in once, THEN delete the password field.');
console.log('Until then the plaintext password is the only way back in.');
