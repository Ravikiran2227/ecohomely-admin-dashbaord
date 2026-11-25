/* eslint-disable max-len */
/**
 * Authentication and authorisation middleware for the legacy admin Express API.
 *
 * WHY THIS EXISTS
 * ---------------
 * `functions/index.js` exports an Express app (`app`) with ~40 routes and no
 * authentication of any kind. Any caller who can reach the function can read
 * and modify every customer, partner, booking and payment record.
 *
 * Mitigating context, measured 2026-11-14: the deployed `app` function has an
 * EMPTY invoker IAM policy, so it is not callable from the public internet
 * without a Google credential. The exposure is latent rather than live. That
 * is a reason to fix it calmly, not a reason to leave it.
 *
 * This file is NEW and standalone. It does not modify index.js. Wiring
 * instructions are at the bottom.
 *
 * DEPENDENCY: admins must exist in Firebase Auth with custom claims. Until
 * that migration lands (Stage 0 step 5.2) every request will 401, which is why
 * this must not be wired in before the accounts exist.
 */

const admin = require("firebase-admin");

/** Roles, mirroring dashbord/src/config/rbac.js. */
const ROLE_SUPER_ADMIN = "super_admin";
const ROLE_ADMIN = "admin";
const ROLE_SUB_ADMIN = "sub_admin";

const ROLE_RANK = {
  [ROLE_SUB_ADMIN]: 1,
  [ROLE_ADMIN]: 2,
  [ROLE_SUPER_ADMIN]: 3,
};

/**
 * Pull a bearer token off the request.
 * Deliberately strict: no token in query strings, because query strings end up
 * in access logs, browser history and referrer headers.
 */
function extractBearerToken(req) {
  const header = req.get("authorization") || "";
  if (!header.startsWith("Bearer ")) return null;
  const token = header.slice(7).trim();
  return token.length > 0 ? token : null;
}

/** Normalise whatever shape the claims arrive in to a single role string. */
function roleFromClaims(claims = {}) {
  if (claims.superAdmin === true || claims.role === ROLE_SUPER_ADMIN) return ROLE_SUPER_ADMIN;
  if (claims.admin === true || claims.role === ROLE_ADMIN) return ROLE_ADMIN;
  if (claims.role === ROLE_SUB_ADMIN) return ROLE_SUB_ADMIN;
  return null;
}

/**
 * Verify the caller is a signed-in admin. Attaches `req.admin`.
 *
 * Responses are deliberately vague — "Unauthorized" rather than "no such
 * admin" or "wrong password" — so the endpoint cannot be used to enumerate
 * valid accounts.
 */
async function requireAdmin(req, res, next) {
  const token = extractBearerToken(req);
  if (!token) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  let decoded;
  try {
    // checkRevoked: true so that disabling an admin takes effect immediately
    // rather than when their token happens to expire.
    decoded = await admin.auth().verifyIdToken(token, true);
  } catch (error) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  const role = roleFromClaims(decoded);
  if (!role) {
    return res.status(403).json({ error: "Forbidden" });
  }

  req.admin = {
    uid: decoded.uid,
    email: decoded.email || null,
    role,
    rank: ROLE_RANK[role] || 0,
    // Area/city scoping from rbac.js, for handlers that need it.
    areas: Array.isArray(decoded.areas) ? decoded.areas : [],
    cities: Array.isArray(decoded.cities) ? decoded.cities : [],
  };

  return next();
}

/**
 * Require at least the given role.
 *   app.delete('/customers/:id', requireAdmin, requireRole('super_admin'), handler)
 */
function requireRole(minimumRole) {
  const needed = ROLE_RANK[minimumRole] || 0;
  return (req, res, next) => {
    if (!req.admin) return res.status(401).json({ error: "Unauthorized" });
    if (req.admin.rank < needed) return res.status(403).json({ error: "Forbidden" });
    return next();
  };
}

/**
 * CORS allowlist. `cors({ origin: true })` reflects whatever Origin the caller
 * sends, which means any website can call this API from a visitor's browser.
 *
 * Set DASHBOARD_ORIGINS as a comma-separated list in the function config.
 */
function corsAllowlist() {
  const configured = String(process.env.DASHBOARD_ORIGINS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  return (origin, callback) => {
    // Same-origin and server-to-server requests send no Origin header.
    if (!origin) return callback(null, true);
    if (configured.includes(origin)) return callback(null, true);
    return callback(new Error("Origin not allowed"));
  };
}

/**
 * Minimal in-memory rate limiter, per admin uid.
 *
 * HONEST LIMITATION: Cloud Functions scale horizontally and instances are
 * recycled, so this counter is per-instance and resets often. It blunts a
 * runaway script; it is NOT a security control. Real rate limiting belongs in
 * Redis or Cloud Armor and is a Stage 1 item.
 */
function rateLimit({ windowMs = 60000, max = 120 } = {}) {
  const hits = new Map();

  return (req, res, next) => {
    const key = req.admin?.uid || req.ip || "anonymous";
    const now = Date.now();
    const entry = hits.get(key);

    if (!entry || now > entry.resetAt) {
      hits.set(key, { count: 1, resetAt: now + windowMs });
      return next();
    }

    entry.count += 1;
    if (entry.count > max) {
      res.set("Retry-After", String(Math.ceil((entry.resetAt - now) / 1000)));
      return res.status(429).json({ error: "Too many requests" });
    }
    return next();
  };
}

/**
 * Strip fields that must never leave the server, whatever a handler passes to
 * res.json(). Defence in depth: `/admin/login` currently returns the whole
 * admin document including its plaintext `password`.
 */
const FORBIDDEN_RESPONSE_KEYS = new Set([
  "password", "passwordHash", "mpin", "otp", "secret", "apiKey",
  "privateKey", "refreshToken", "accessToken",
]);

function scrubResponse() {
  return (req, res, next) => {
    const original = res.json.bind(res);
    res.json = (body) => original(scrub(body));
    next();
  };
}

function scrub(value, depth = 0) {
  if (depth > 8 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => scrub(item, depth + 1));

  const out = {};
  for (const [key, val] of Object.entries(value)) {
    if (FORBIDDEN_RESPONSE_KEYS.has(key)) continue;
    out[key] = scrub(val, depth + 1);
  }
  return out;
}

module.exports = {
  requireAdmin,
  requireRole,
  corsAllowlist,
  rateLimit,
  scrubResponse,
  ROLE_SUPER_ADMIN,
  ROLE_ADMIN,
  ROLE_SUB_ADMIN,
};

/* ===========================================================================
 * WIRING — four edits in functions/index.js, after admins exist in Firebase Auth
 * ===========================================================================
 *
 * 1. Replace the open CORS policy:
 *
 *      -  app.use(cors({ origin: true }));
 *      +  const { corsAllowlist } = require('./middleware/adminAuth');
 *      +  app.use(cors({ origin: corsAllowlist(), credentials: true }));
 *
 * 2. Guard every route. Mount the middleware once, before the route
 *    definitions, so a new route cannot be added unprotected by accident:
 *
 *      +  const { requireAdmin, rateLimit, scrubResponse } = require('./middleware/adminAuth');
 *      +  app.use(scrubResponse());
 *      +  app.use('/health', (req, res) => res.json({ ok: true }));  // before the guard
 *      +  app.use(requireAdmin, rateLimit());
 *
 * 3. DELETE the route enumerator. It advertises the full attack surface:
 *
 *      -  app.get('/__routes', ...)
 *
 * 4. Fix /admin/login. It currently queries by plaintext password and returns
 *    the admin document, password field included. It should be removed
 *    entirely once the dashboard signs in through Firebase Auth — the client
 *    gets its token from Firebase, not from this endpoint.
 *
 * Verify afterwards (expect 401, not 200):
 *
 *      curl -i https://<region>-<project>.cloudfunctions.net/app/customers
 * =========================================================================== */
