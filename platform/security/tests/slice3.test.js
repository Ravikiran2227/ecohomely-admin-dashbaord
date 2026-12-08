import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { initializeTestEnvironment, assertFails, assertSucceeds } from '@firebase/rules-unit-testing';
import {
  doc, getDoc, setDoc, updateDoc, deleteDoc, addDoc, collection, getDocs,
  collectionGroup, query, where,
} from 'firebase/firestore';
import { beforeAll, afterAll, beforeEach, describe, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const rules = readFileSync(join(here, '..', 'firestore.rules.slice3'), 'utf8');

let env;
let db;

beforeAll(async () => {
  env = await initializeTestEnvironment({ projectId: 'eco-slice3', firestore: { rules } });
  // Unauthenticated, because that is what every real request looks like today.
  db = env.unauthenticatedContext().firestore();
});

beforeEach(async () => {
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async (ctx) => {
    const raw = ctx.firestore();
    await setDoc(doc(raw, 'cashback', 'c1'), {
      authId: 'partner-1', amount: 100, status: 'requested', createdAt: 'x',
    });
  });
});

afterAll(async () => {
  await env?.cleanup();
});

// ---------------------------------------------------------------------------
describe('slice 3 — carries every earlier lock', () => {
  const LOCKED = ['otp_verifications', 'admin', 'professions', 'devices',
    'partnerRegistrationPayments', 'listingPayments'];

  for (const name of LOCKED) {
    it(`denies ${name}`, async () => {
      await assertFails(getDoc(doc(db, name, 'x')));
      await assertFails(setDoc(doc(db, name, 'x'), { a: 1 }));
    });
  }

  it('still allows collection group queries', async () => {
    await assertSucceeds(getDocs(collectionGroup(db, 'workers')));
    await assertSucceeds(getDocs(collectionGroup(db, 'servicemen')));
    await assertSucceeds(getDocs(collectionGroup(db, 'Bookings')));
    await assertSucceeds(
      getDocs(query(collectionGroup(db, 'messages'), where('receiverId', '==', 'u1'))),
    );
  });
});

// ---------------------------------------------------------------------------
describe('slice 3 — catalogue is readable, not writable', () => {
  const CATALOGUE = ['offers', 'couponCodes', 'instantServicePacks',
    'instantServiceProfessions', 'instantConfig'];

  for (const name of CATALOGUE) {
    it(`${name}: read allowed, write denied`, async () => {
      await assertSucceeds(getDoc(doc(db, name, 'x')));
      await assertFails(setDoc(doc(db, name, 'x'), { price: 1 }));
    });
  }

  it('leaves the deliberately-excluded collections writable', async () => {
    // Each of these would break something if frozen — see the slice 2 header.
    await assertSucceeds(setDoc(doc(db, 'app_config', 'v'), { a: 1 }));
    await assertSucceeds(setDoc(doc(db, 'areaNames', 'a'), { a: 1 }));
    await assertSucceeds(setDoc(doc(db, 'announcements', 'n'), { a: 1 }));
  });
});

// ---------------------------------------------------------------------------
describe('slice 3 — cashback, the live money path', () => {
  it('allows a genuine withdrawal request (the partner apps must keep working)', async () => {
    // partner/Screens/account.js:1341 — fixed ₹100 cashback
    await assertSucceeds(
      addDoc(collection(db, 'cashback'), {
        authId: 'partner-1', amount: 100, status: 'requested',
        mode: 'online', paymentMethod: 'upi', paymentDetails: 'x@upi',
      }),
    );
  });

  it('allows a variable-amount wallet withdrawal', async () => {
    // partner/Screens/WalletWithdrawScreen.js:88 — `amount: amt`, not a constant.
    // The target ruleset had `amount == 100` hardcoded, which would have broken
    // this. Found by reading the call site rather than trusting the matrix.
    await assertSucceeds(
      addDoc(collection(db, 'cashback'), {
        authId: 'partner-1', amount: 2750, status: 'requested',
        type: 'wallet', mode: 'neft', paymentMethod: 'bank',
      }),
    );
  });

  it('BLOCKS creating an already-approved request', async () => {
    await assertFails(
      addDoc(collection(db, 'cashback'), {
        authId: 'attacker', amount: 50000, status: 'approved',
      }),
    );
  });

  it('BLOCKS a negative or zero amount', async () => {
    await assertFails(
      addDoc(collection(db, 'cashback'), { authId: 'p', amount: 0, status: 'requested' }),
    );
    await assertFails(
      addDoc(collection(db, 'cashback'), { authId: 'p', amount: -500, status: 'requested' }),
    );
  });

  it('BLOCKS an absurd amount', async () => {
    await assertFails(
      addDoc(collection(db, 'cashback'), { authId: 'p', amount: 99999999, status: 'requested' }),
    );
  });

  it('BLOCKS a non-numeric amount', async () => {
    await assertFails(
      addDoc(collection(db, 'cashback'), { authId: 'p', amount: '100', status: 'requested' }),
    );
  });

  it('allows the dashboard to approve (status may change)', async () => {
    await assertSucceeds(updateDoc(doc(db, 'cashback', 'c1'), { status: 'approved' }));
  });

  it('BLOCKS inflating the amount of an existing request', async () => {
    await assertFails(updateDoc(doc(db, 'cashback', 'c1'), { amount: 99999 }));
  });

  it('BLOCKS redirecting an existing request to another payee', async () => {
    await assertFails(updateDoc(doc(db, 'cashback', 'c1'), { authId: 'attacker' }));
  });

  it('BLOCKS deleting the trail', async () => {
    await assertFails(deleteDoc(doc(db, 'cashback', 'c1')));
  });

  it('applies the same rules to the alias spellings', async () => {
    // The dashboard resolves `cashbacks` through COLLECTION_ALIASES. Without
    // this the constraint is bypassed by using a different name.
    await assertFails(
      addDoc(collection(db, 'cashbacks'), { authId: 'a', amount: 50000, status: 'approved' }),
    );
    await assertFails(
      addDoc(collection(db, 'Cashbacks'), { authId: 'a', amount: 50000, status: 'approved' }),
    );
  });

  it('documents what is NOT fixed: reads stay open', async () => {
    // Bank account numbers and UPI ids remain world-readable. Only identity
    // can close this, and the apps do not authenticate yet.
    await assertSucceeds(getDoc(doc(db, 'cashback', 'c1')));
  });
});
