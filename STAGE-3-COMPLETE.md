# Stage 3 — Admin API parity: COMPLETE on dev

**2026-11-18.** All ported routes live at `ecohomely-api-910409649668.asia-south1.run.app`, dev only.

## 30 routes, every one guarded

```
13/13 admin routes tested unauthenticated -> 401
__routes          -> 404  (deleted: route-enumeration disclosure)
areas/initialize  -> 404  (not ported: seeding is a migration)
health / catalog  -> 200  (public, unaffected)
```

**129 API tests + 151 rules tests = 280.**

## What each route gained

The legacy Express API had **none** of these on **any** of its 40 routes:

| | |
|---|---|
| Authentication | verified Firebase ID token, `checkRevoked: true` |
| Authorisation | named permission against a role matrix, server-side |
| Input validation | Zod, unknown keys rejected |
| Response schema | allowlist — a new column cannot leak |
| Audit | actor uid recorded on every mutation |
| Caching | `no-store` on everything |

## Route map (plan.md §11)

| Legacy | New | Permission |
|---|---|---|
| `GET /users` | `GET /v1/admin/customers` | customers.read |
| `GET /users/:id` | `GET /v1/admin/customers/{id}` | customers.read |
| `PUT /users/:id` | `PATCH /v1/admin/customers/{id}` | customers.write |
| `DELETE /users/:id` | `DELETE /v1/admin/customers/{id}` | **customers.delete** (super_admin) |
| `GET /servicemen` | `GET /v1/admin/partners` | partners.read |
| `GET /servicemen/:id` | `GET /v1/admin/partners/{id}` | partners.read |
| `PUT /servicemen/:id` | `PATCH /v1/admin/partners/{id}` | partners.write |
| `DELETE /servicemen/:id` | `DELETE /v1/admin/partners/{id}` | **partners.delete** |
| `PATCH /servicemen/:id/approve` | `POST /v1/admin/partners/{id}/approval` | partners.approve |
| `PATCH /servicemen/:id/flag` | `POST /v1/admin/partners/{id}/flags` | moderation.write |
| `PATCH /servicemen/:id/accountEdited` | `POST /v1/admin/partners/{id}/corrections` | partners.write |
| `GET /servicemen/:id/bookings` | `GET /v1/admin/partners/{id}/bookings` | bookings.read |
| `GET /servicemen/:id/reviews` | `GET /v1/admin/partners/{id}/reviews` | partners.read |
| `GET /servicemen/:uid/stats` | `GET /v1/admin/partners/{id}/stats` | partners.read |
| `GET /stats` | `GET /v1/admin/dashboard/kpis` | dashboard.read |
| `GET /assistance` | `GET /v1/admin/assistance` | assistance.read |
| `PATCH /assistance/:id/solved` | `POST /v1/admin/assistance/{id}/resolve` | assistance.write |
| `/area-names` CRUD | `/v1/admin/areas` CRUD | catalog.write |
| `/professions` CRUD | `/v1/admin/professions` CRUD | catalog.write |
| `GET /referrals` | `GET /v1/admin/referrals` | finance.read |
| `PATCH /referrals/:id/approve\|decline` | `POST /v1/admin/referrals/{id}/decision` | **finance.write** |
| `GET /cashback` | `GET /v1/admin/cashbacks` | finance.read |
| `PUT /cashback/:id/status` | `POST /v1/admin/cashbacks/{id}/status` | **finance.write** |
| `POST /admin/login` | **not ported** — Firebase Auth replaces it | — |
| `/*/initialize` | **not ported** — seeding is a migration | — |
| `GET /__routes` | **deleted** | — |

## Decisions worth knowing

**Approval and rating are absent from the generic partner patch.** Otherwise `partners.write` would
silently grant `partners.approve`, and an admin could set a rating customers rely on. Two tests assert
a 400.

**Partner stats are computed, never read from a stored field.** The partner app can write
`servicemenStats` today (access-matrix.md Q4), so trusting it would let a partner author the numbers
customers choose them by.

**Cashback responses carry no bank details.** The documents hold `accountNumber` and UPI ids; the
response schema has no such fields, so they cannot leave through the API. There is a test asserting
the exact values never appear.

**Money decisions need `finance.write` (super_admin).** Reading finance needs `finance.read` (admin).
A sub_admin cannot see it at all.

**Seed endpoints were not ported.** `/area-names/initialize` let anyone reseed the catalogue over
HTTP. Seeding belongs in a migration.

## Two defects the tests caught

1. **Auth ran after body validation** — an unauthenticated caller with a bad body got 400 and learned
   the schema. Moved to `onRequest`, so authentication is the first thing that happens.
2. **204 responses 500'd** — `reply.send(null)` put `null` through the Zod serializer. Same shape as
   the 304 bug earlier today. Four handlers fixed.

## Not done

**The repository is in-memory.** Guard, permissions, contracts and audit are real and tested; the data
is not. A Firestore adapter is the next piece, and it is mechanical — the same shape as the catalog one
already written.

**The dashboard still calls Firestore directly.** Pointing `apiClient` at these routes and turning
`VITE_FIREBASE_FALLBACK` off is Stage 3's last mile.

**Nothing is in production.** The legacy `functions/` API is untouched and still serving.

---

## Firestore adapter + dashboard wiring — 2026-11-18

**The admin API now serves real data.** Verified by signing in as the dev super admin and calling it:

```
200  /v1/admin/me              role=super_admin
200  /v1/admin/dashboard/kpis  customers=14 partners=17 pending=7
200  /v1/admin/customers       2 rows, hasMore=true
200  /v1/admin/partners        2 rows
200  /v1/admin/areas           Simhachalam, Gajuwaka, Dabagarden
200  /v1/admin/bookings        2 rows
200  /v1/admin/cashbacks       2 rows

bank detail leak check: clean
```

`/v1/admin/professions` returned none. That is either a genuinely empty collection on dev or
documents without a `name` — worth confirming before production, since the same adapter runs there.

### Adapter decisions

**`update()`, never `set()`.** A patch must not blank fields by omission. The legacy
`PUT /users/:id` wrote whatever body it was given over the document.

**Every list capped at 500.** A runaway collection must not exhaust a 512 MiB Cloud Run instance.

**One failing alias does not blank the list.** `scan()` catches per-collection, so a missing or
denied alias costs those rows and nothing else.

**Bank details are not mapped at all.** `toCashback()` has no `accountNumber`, `paymentDetails` or
`bankName`. They cannot leak even if someone later loosens the response schema.

**Partner rating is averaged from reviews**, never read from `servicemenStats` — the partner app can
write that collection today.

**Audit rows go to `activityLogs`**, and a failed audit write never fails the operation it describes.

### Dashboard wiring

`adminAuth.js` now hands `apiClient` a **token provider**, not a token string:

```js
setAuthToken(() => credential.user.getIdToken())
```

Firebase ID tokens expire after an hour; `getIdToken()` refreshes silently, so a long admin session
keeps working instead of 401ing partway through. `clearAuthToken()` runs on every rejected sign-in.

Config template: [.env.development.example](.env.development.example). `VITE_FIREBASE_FALLBACK`
stays **true** for now — the dashboard uses the API where it can and Firestore where it cannot, so a
missing endpoint degrades instead of breaking a screen. Turning it off is the Stage 3 exit criterion.

**280 tests.** Nothing in production.
