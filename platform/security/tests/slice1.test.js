import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { initializeTestEnvironment, assertFails, assertSucceeds } from '@firebase/rules-unit-testing';
import { doc, getDoc, setDoc, collection, getDocs, collectionGroup, query, where } from 'firebase/firestore';
import { beforeAll, afterAll, describe, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const rules = readFileSync(join(here, '..', 'firestore.rules.slice1'), 'utf8');

let env;
let db;

beforeAll(async () => {
  env = await initializeTestEnvironment({ projectId: 'eco-slice1', firestore: { rules } });
  // Slice 1 is identity-blind by design: the apps have no Firebase Auth, so
  // every test here runs UNAUTHENTICATED. That is what real app traffic looks
  // like today.
  db = env.unauthenticatedContext().firestore();
});

afterAll(async () => {
  await env?.cleanup();
});

// The six collections touched only by Cloud Functions. The Admin SDK bypasses
// rules, so denying clients here cannot break any feature.
const LOCKED = [
  'otp_verifications',
  'admin',
  'professions',
  'devices',
  'partnerRegistrationPayments',
  'listingPayments',
];

describe('slice 1 — locked collections are invisible to clients', () => {
  for (const name of LOCKED) {
    it(`denies reading ${name}`, async () => {
      await assertFails(getDoc(doc(db, name, 'anything')));
    });

    it(`denies listing ${name}`, async () => {
      await assertFails(getDocs(collection(db, name)));
    });

    it(`denies writing ${name}`, async () => {
      await assertFails(setDoc(doc(db, name, 'anything'), { x: 1 }));
    });
  }

  it('denies reading an OTP by phone number — the F6 attack', async () => {
    await assertFails(getDoc(doc(db, 'otp_verifications', '+919876543210')));
  });

  it('denies forging a verified OTP — the F6 write attack', async () => {
    await assertFails(
      setDoc(doc(db, 'otp_verifications', '+919876543210'), {
        otp: '000000',
        verified: true,
        attempts: 0,
      }),
    );
  });

  it('denies reading a legacy admin document with its plaintext password', async () => {
    await assertFails(getDocs(collection(db, 'admin')));
  });
});

// The other half of the contract, and the half that actually protects users:
// slice 1 must change NOTHING else. If any of these fail, deploying it would
// break a live feature.
describe('slice 1 — everything else is untouched', () => {
  const UNAFFECTED = [
    'users',
    'servicemen',
    'Bookings',
    'invoices',
    'cashback',
    'reviews',
    'messages',
    'toLetListingChats',
    'propertyListings',
    'announcements',
    'areaNames',
    'servicemenStats',
    'deletionRequests',
    'accountDeletionRequests',
    'admins',          // dashboard login still needs these - see note below
    'managers',
    'sub_managers',
    'adminUsers',
  ];

  for (const name of UNAFFECTED) {
    it(`still allows reading ${name}`, async () => {
      await assertSucceeds(getDoc(doc(db, name, 'sample')));
    });

    it(`still allows writing ${name}`, async () => {
      await assertSucceeds(setDoc(doc(db, name, 'sample'), { x: 1 }));
    });
  }

  it('still allows the users subcollections the apps rely on', async () => {
    await assertSucceeds(setDoc(doc(db, 'users/u1/Bookings/b1'), { x: 1 }));
    await assertSucceeds(setDoc(doc(db, 'users/u1/Bookings/b1/live/position'), { latitude: 17.7, longitude: 83.3 }));
    await assertSucceeds(getDoc(doc(db, 'users/u1/propertyListings/l1')));
  });
});

// Added before the production deploy, 2026-11-16.
//
// `devices` is locked at the top level, but the customer app uses a
// SUBCOLLECTION of the same name: users/{uid}/devices/{installId}
// (ecohomely-tolet/utils/deviceSessions.js:103,145) which powers the
// "Active Devices" screen.
//
// match /{collection}/{document=**} binds {collection} to the FIRST path
// segment only, so users/x/devices/y should bind to `users` and stay open.
// If that reasoning is wrong, the Active Devices screen breaks silently —
// exactly the failure mode this whole exercise is about.
describe('slice 1 — same-named subcollections must NOT be caught', () => {
  it('allows users/{uid}/devices/{id} even though top-level devices is locked', async () => {
    await assertSucceeds(getDoc(doc(db, 'users/u1/devices/install-1')));
    await assertSucceeds(setDoc(doc(db, 'users/u1/devices/install-1'), { lastSeen: 1 }));
    await assertSucceeds(getDocs(collection(db, 'users/u1/devices')));
  });

  it('still denies the top-level devices collection', async () => {
    await assertFails(getDoc(doc(db, 'devices', 'install-1')));
  });

  it('allows a servicemen subcollection named like a locked collection', async () => {
    await assertSucceeds(setDoc(doc(db, 'servicemen/s1/professions/p1'), { name: 'x' }));
  });

  it('still denies the top-level professions collection', async () => {
    await assertFails(setDoc(doc(db, 'professions', 'p1'), { name: 'x' }));
  });
});

// Regression tests, 2026-11-16. The first production deploy of slice 1 denied
// every collectionGroup() query — 54 PERMISSION_DENIED in 45 minutes — because
// `match /{collection}/{document=**}` binds only the first path segment and so
// does not cover collection groups. The previous `match /{document=**}` did.
describe('slice 1 — collection group queries must still work', () => {
  it('allows the dashboard worker group queries', async () => {
    await assertSucceeds(getDocs(collectionGroup(db, 'workers')));
    await assertSucceeds(getDocs(collectionGroup(db, 'servicemen')));
  });

  it('allows the booking group query', async () => {
    await assertSucceeds(getDocs(collectionGroup(db, 'Bookings')));
  });

  it('allows the customer To-Let chat unread query', async () => {
    // ecohomely-tolet/utils/toLetListingChatService.js:105
    await assertSucceeds(
      getDocs(query(collectionGroup(db, 'messages'), where('receiverId', '==', 'u1'))),
    );
  });

  it('does NOT re-open a locked collection through a group match', async () => {
    // {path=**} matches zero segments too, so a group match on a locked name
    // would reopen the top-level collection. None of the four is locked.
    await assertFails(getDocs(collectionGroup(db, 'otp_verifications')));
    await assertFails(getDocs(collectionGroup(db, 'professions')));
    await assertFails(getDoc(doc(db, 'otp_verifications', '+919876543210')));
  });
});
