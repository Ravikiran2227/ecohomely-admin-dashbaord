# Firebase Auth Integration — the unlock

**Status: design, not built.** This is the prerequisite for `firestore.rules.target` and
`storage.rules.target`, and therefore for closing almost every finding in the audit.

---

## The problem, stated precisely

Neither app signs in to Firebase. Login is MSG91 OTP, and the user id is kept in `AsyncStorage`.
Nothing calls `signInWithCustomToken`, `signInAnonymously` or `signInWithPhoneNumber` on the live path.
`RegisterOtpVerification.js:171` even branches on `if (currentUser)` with an `else`, anticipating null.
Production audit logs agree: `requestAttributes.auth: {}`.

So `request.auth` is null on every request from every app, and the dashboard too.

**Consequence:** security rules have no identity to test. Not "weak identity" — *none*. Which means:

- Every protective rule you would naturally write locks out all users
- "Only the owner can read this" is not expressible
- The database is open because, as things stand, it has to be for the apps to work

Every open hole in the audit traces back to this. `firestore.rules` is `allow read, write: if true`
because there is no alternative that keeps the apps running. Fix this and the rest becomes ordinary
work.

---

## The design

```
 App                     Cloud Function                 Firebase
  |                            |                            |
  |-- MSG91 widget OTP ------->|                            |
  |   (unchanged)              |                            |
  |                            |                            |
  |-- POST /auth/session ----->|                            |
  |   { reqId, phone }         |                            |
  |                            |-- verify with MSG91 ------>|
  |                            |   server-side, not device  |
  |                            |                            |
  |                            |-- createCustomToken(uid,   |
  |                            |     { partner?, admin? })  |
  |<-- { customToken } --------|                            |
  |                            |                            |
  |-- signInWithCustomToken -------------------------------->|
  |<-- ID token, request.auth now populated -----------------|
```

### Why a Cloud Function has to verify the OTP

Today the device decides whether the OTP was correct. If the app asks for a token after its own
client-side check, anyone can skip the check and request a token for any phone number. **The server must
be the one that confirms the OTP**, or the custom token is worthless.

This is the same change that fixes the MSG91-token-in-the-bundle problem (F3), because the widget
credentials move server-side at the same time. One piece of work, two findings closed.

### Claims to mint

| Claim | Who gets it | Used by |
|---|---|---|
| *(uid)* | everyone | `isOwner()` in the rules |
| `partner: true` | partner app users | `isPartner()` |
| `admin: true` | dashboard admins | `isAdmin()` |
| `superAdmin: true` | super admins | `isSuperAdmin()` |
| `areas`, `cities` | scoped admins | `rbac.js` area scoping |

Claims are capped at 1000 bytes; keep `areas`/`cities` as short codes, not names.

**Claims are baked into the ID token and persist until it refreshes (up to an hour).** Revoking an
admin requires `revokeRefreshTokens()` plus `verifyIdToken(token, true)` on the server — which is why
the admin middleware already passes `checkRevoked: true`.

---

## The uid problem — the part that needs the most care

Both apps already have uids in `AsyncStorage`, and Firestore documents are keyed by them. The custom
token **must** mint the *same* uid, or every existing user appears to be a brand-new person with no
bookings, no history and no wallet.

```js
// Right: reuse the existing document id as the Firebase uid.
const existing = await db.collection('users').where('phoneNumber', '==', phone).limit(1).get();
const uid = existing.empty ? db.collection('users').doc().id : existing.docs[0].id;
return admin.auth().createCustomToken(uid, claims);
```

Two cases to work out before writing code, because they are data problems rather than code problems:

1. **The same phone number in both `users` and `servicemen`.** One human, two uids. Decide whether a
   person can hold both roles on one Firebase identity, and what happens to the second document.
2. **Duplicate or orphaned user documents.** `migrateOrphanUserDocs` exists in the codebase, which
   suggests this has already happened at least once. Audit before migrating, not after.

---

## Rollout — do not flip this in one release

Rules cannot distinguish "signed in" from "old app version" — an app that has not been updated simply
has no auth, and tightening the rules logs those users out permanently with no way back except a store
update.

**Phase 1 — mint, don't enforce.** Ship the function and the `signInWithCustomToken` call. Rules stay
as they are. Nothing changes for users; everything keeps working whether sign-in succeeds or not.

**Phase 2 — measure.** With Data Access logging already on, count the share of Firestore traffic
carrying `auth`. Wait for adoption to plateau — this is an OTA for most users, but some will lag.
**Do not guess this number; read it.**

**Phase 3 — admins first.** Migrate the dashboard to real Firebase Auth and tighten the admin
collections. This group is small, known, and reachable by phone if it goes wrong. It also closes the
plaintext-password finding, which cannot be closed before this step.

**Phase 4 — tighten app rules**, collection by collection, starting with ones that fail visibly rather
than silently. The listener error handlers shipped in Stage 0 are what make this observable.

**Phase 5 — remove the fallbacks**, including `VITE_FIREBASE_FALLBACK` in the dashboard.

---

## Why this is bigger than Stage 0

It touches both apps' login flows, the dashboard's auth, the uid model, and every existing user record.
It needs a staged rollout measured against real adoption, not a date.

Stage 0 was scoped as "stop the bleeding without changing architecture". This is an architecture change.

**But it should be the very next thing after Stage 0**, because without it Stage 0's main deliverable —
the security rules — cannot be deployed at all. The slices that *can* ship (`slice1`, `slice2`) close
six collections and freeze five catalogues. Everything else in `firestore.rules.target` waits on this
document becoming code.
