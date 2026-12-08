# Secret Inventory & Rotation Runbook

**Compiled 2026-11-14 from source. No secret values appear in this document, and none should ever be
added to it.** Locations only — the value belongs in Secret Manager or function config, never in a file
that gets committed, pasted into chat, or attached to a ticket.

---

## A. Credentials that ship inside the app bundle

**These cannot be protected by rotation.** Anything compiled into a React Native app can be extracted
from the APK or IPA in minutes. Rotating them produces a *new* extractable secret. They are listed first
because the fix is architectural, not operational.

| Credential | Location | Risk | Real fix |
|---|---|---|---|
| MSG91 widget id | `ecohomely-tolet/Services/msg91OtpWidget.js:9` | Extractable | Move OTP send/verify behind a Cloud Function; the app calls your API, never MSG91 |
| MSG91 auth token | `ecohomely-tolet/Services/msg91OtpWidget.js:10` | **Extractable — can send OTPs at your cost** | As above |
| MSG91 email widget id | `ecohomely-tolet/Services/msg91OtpWidget.js:278` | Extractable | As above |
| MSG91 widget id (partner) | `ecohomely-partner/Services/msg91OtpWidget.js:14` | Extractable | As above |
| Google Maps API key | `ecohomely-tolet/Screens/Location/AddLocation.js:29` | Billing abuse | HTTP referrer / app restrictions in Cloud Console |
| Google Maps API key | `ecohomely-tolet/Screens/Location/index.js:127` | Billing abuse | As above |
| Google Maps API key | `ecohomely-tolet/utils/vizagPlaceSearch.js:3` | Billing abuse | As above |
| Google Maps API key | `ecohomely-partner/Screens/Location/AddLocation.js:36` | Billing abuse | As above |
| Google Maps API key | `ecohomely-partner/utils/locationAddress.js:5` | Billing abuse | As above |
| Google Maps API key | `ecohomely-partner/utils/partnerMap.js:5` | Billing abuse | As above |

### F12 — Google Maps keys were not previously recorded

Six hardcoded Maps keys across both apps, found while compiling this inventory. They are a **billing**
risk rather than a data one: an extracted key can be used by anyone to make Maps calls billed to you,
and Maps is expensive per call.

Unlike MSG91, this one has a proper fix that does not need an architecture change: **restrict each key**
in Cloud Console to your Android package name + SHA-1 and your iOS bundle id, and limit it to the
specific APIs in use (Places, Geocoding, Maps SDK). A restricted key is safe to ship. Do this before
rotating anything — rotating an unrestricted key just produces a new abusable key.

Also set a Maps billing budget alert. Key abuse usually shows up as a bill, not an incident.

---

## B. Server-side credentials — correctly handled

These are read from environment config, not hardcoded. Verified in `ecohomely-tolet/functions/index.js`.

| Credential | How it is read |
|---|---|
| Agora app certificate | `process.env.AGORA_APP_CERTIFICATE` → `functions.config().agora.certificate` → `''` |
| Agora customer id / secret | `process.env` → `functions.config()` |
| Agora GCS recording keys | `process.env.AGORA_GCS_ACCESS_KEY` / `_SECRET` |
| Razorpay key id / secret | `functions.config().razorpay.*` → `process.env.RAZORPAY_*` |
| Storage cleanup secret | `process.env.STORAGE_CLEANUP_SECRET` |

Two notes:

- `AGORA_APP_ID` has a hardcoded fallback. That is acceptable — an Agora app id is not secret on its
  own; the **certificate** is what signs tokens, and that correctly falls back to empty.
- **`functions.config()` is deprecated** and is being retired by Firebase. Migrating these to `.env`
  files with Secret Manager references should be planned. Not a Stage 0 task, but it will become
  forced work.

---

## C. Credentials held outside the repository

| Credential | Where | Notes |
|---|---|---|
| Firebase Admin service account | `firebase-adminsdk-fbsvc@ecohomely-app` | Holds `storage.admin`, `firebaseauth.admin`, `cloudfunctions.admin`. **No keys created in 90 days** (verified 2026-11-14) |
| Default compute service account | `820094665311-compute@…` | Has `roles/editor` — broader than needed; Google default |
| App Engine default service account | `ecohomely-app@appspot…` | Has `roles/editor` — same |
| Google Play service account | CI / release pipeline | Rotation rehearsal target (step 2.5) |
| Razorpay webhook secret | Razorpay dashboard | **Highest-risk rotation** — see below |

---

## D. Rotation order and method

Rotate in this order. It runs lowest-blast-radius first so the sequence is rehearsed before it matters.

### 1. Google Play service account — no user impact
CI only. If it breaks, a release fails; nobody using the apps notices. Do this first *because* it is
harmless — it is the rehearsal.

### 2. Agora
Create new credentials, deploy functions with both configured if supported, verify a call connects, then
retire the old. Calls in progress use already-issued tokens (1-hour TTL), so there is a natural drain
window.

### 3. MSG91 — a holding action, not a fix
Rotating re-exposes a new token in the next app build. Do it only if you believe the current token is
actively abused. The cap you set on 2026-11-14 is the real near-term control. The fix is server-side OTP.

**Do not IP-restrict the widget token.** It is called from users' phones — restricting it by IP breaks
every login.

### 4. Firebase service account — create new, do not regenerate
Create a **new least-privilege** service account rather than regenerating the existing broad one.
Migrate functions to it, verify, then **disable the old one — do not delete it — for 7 days.** A disabled
account can be re-enabled in seconds if something was missed; a deleted one cannot, and you will not
discover the dependency until a nightly job fails.

### 5. Razorpay — last, and most carefully
**Ask Razorpay first whether both the old and new webhook signatures can be accepted during a
transition** (Stage 0 task 1.4). That answer determines everything.

The failure mode is specific and expensive: if the webhook secret is rotated while a payment is in
flight, Razorpay signs the callback with the new secret, your function rejects it with the old one, and
you end up with **money captured but no booking recorded**. The customer is charged and has nothing.

If dual signatures are not supported, rotate in a window with no in-flight payments and verify a test
payment end to end before reopening.

---

## E. If a secret is exposed

1. **Treat it as compromised immediately.** Not "if someone found it" — assume they did. Secrets are
   scraped from public repositories within minutes, and exposure through a bundle is permanent.
2. **Rotate first, clean up second.** Removing the commit does not un-leak the value, and the cleanup
   takes longer than the rotation.
3. **Then** remove it from the code and move it to Secret Manager or function config.
4. Check usage logs for the period of exposure where the provider offers them.
5. Record it: date found, date rotated, exposure window, what was accessible.

**Removing a commit is not rotation.** It is the most common mistake, and it leaves the credential valid.

---

## F. What Stage 0 does and does not cover

**Covered:** inventory, rotation order, pre-commit and CI scanning to stop *new* secrets.

**Not covered — and both still need doing:**

- **Secrets already in git history.** The hook scans staged changes; it finds nothing already committed.
  That is step 12.1, a `git filter-repo` purge across all 8 repositories, which force-pushes and
  destroys unpushed local work. It needs an announced freeze.
- **Secrets already in published app bundles.** Nothing can retract these. Only the server-side OTP
  migration removes the exposure.
