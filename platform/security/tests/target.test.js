import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { initializeTestEnvironment, assertFails, assertSucceeds } from '@firebase/rules-unit-testing';
import { doc, getDoc, setDoc, updateDoc, deleteDoc, addDoc, collection, getDocs } from 'firebase/firestore';
import { beforeAll, afterAll, describe, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const rules = readFileSync(join(here, '..', 'firestore.rules.target'), 'utf8');

const CUSTOMER = 'customer-uid-1';
const OTHER = 'customer-uid-2';
const PARTNER = 'partner-uid-1';

let env, anon, customer, other, partner, admin, superAdmin;

beforeAll(async () => {
  env = await initializeTestEnvironment({ projectId: 'eco-target', firestore: { rules } });

  anon = env.unauthenticatedContext().firestore();
  customer = env.authenticatedContext(CUSTOMER).firestore();
  other = env.authenticatedContext(OTHER).firestore();
  partner = env.authenticatedContext(PARTNER, { partner: true }).firestore();
  admin = env.authenticatedContext('admin-uid', { admin: true }).firestore();
  superAdmin = env.authenticatedContext('super-uid', { superAdmin: true }).firestore();

  // Seed with rules disabled, the way real data would already exist.
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, 'users', CUSTOMER), { name: 'Customer A', mpin: '1234' });
    await setDoc(doc(db, 'users', OTHER), { name: 'Customer B' });
    // approvalStatus starts as 'pending' on purpose. Firestore's diff() only
    // reports keys whose VALUE changed, so writing 'approved' over an existing
    // 'approved' would be an empty diff and the self-approval test would pass
    // for the wrong reason.
    await setDoc(doc(db, 'servicemen', PARTNER), { name: 'Partner A', approvalStatus: 'pending', rating: 4.2 });
    await setDoc(doc(db, 'Bookings', 'b1'), { userId: CUSTOMER, servicemanId: PARTNER, status: 'pending' });
    await setDoc(doc(db, 'Bookings', 'b2'), { userId: OTHER, servicemanId: 'someone-else', status: 'pending' });
    await setDoc(doc(db, 'cashback', 'c1'), { authId: PARTNER, amount: 100, status: 'requested' });
    await setDoc(doc(db, 'invoices', 'i1'), { authId: PARTNER, total: 500 });
    await setDoc(doc(db, 'servicemenStats', PARTNER), { jobs: 10, rating: 4.2 });
    await setDoc(doc(db, 'reviews', 'r1'), { userId: CUSTOMER, stars: 5 });
    await setDoc(doc(db, 'admins', 'a1'), { username: 'root', role: 'super_admin' });
  });
});

afterAll(async () => {
  await env?.cleanup();
});

// ---------------------------------------------------------------------------
describe('the blocker — unauthenticated traffic is denied everywhere', () => {
  // This is exactly what both apps look like TODAY. These tests passing is the
  // proof that this ruleset must not be deployed before the auth work lands.
  it('denies an unauthenticated read of a user document', async () => {
    await assertFails(getDoc(doc(anon, 'users', CUSTOMER)));
  });

  it('denies an unauthenticated booking read', async () => {
    await assertFails(getDoc(doc(anon, 'Bookings', 'b1')));
  });

  it('denies an unauthenticated chat write', async () => {
    await assertFails(setDoc(doc(anon, 'messages', 'm1'), { text: 'hi' }));
  });

  it('still allows public catalogue reads before login', async () => {
    await assertSucceeds(getDoc(doc(anon, 'app_config', 'version_control_user')));
    await assertSucceeds(getDoc(doc(anon, 'appConfig', 'x')));
    await assertSucceeds(getDoc(doc(anon, 'announcements', 'n1')));
  });

  it('still allows browsing partners before login', async () => {
    await assertSucceeds(getDoc(doc(anon, 'servicemen', PARTNER)));
  });
});

// ---------------------------------------------------------------------------
describe('users — ownership', () => {
  it('lets the owner read their own record', async () => {
    await assertSucceeds(getDoc(doc(customer, 'users', CUSTOMER)));
  });

  it('stops a signed-in user reading someone else record', async () => {
    await assertFails(getDoc(doc(other, 'users', CUSTOMER)));
  });

  it('lets an admin read any user', async () => {
    await assertSucceeds(getDoc(doc(admin, 'users', CUSTOMER)));
  });

  it('BLOCKS writing mpin from a device, even by the owner (F4)', async () => {
    await assertFails(updateDoc(doc(customer, 'users', CUSTOMER), { mpin: '9999' }));
  });

  it('allows other profile edits by the owner', async () => {
    await assertSucceeds(updateDoc(doc(customer, 'users', CUSTOMER), { name: 'New Name' }));
  });
});

// ---------------------------------------------------------------------------
describe('bookings — participants only', () => {
  it('lets the booking customer read it', async () => {
    await assertSucceeds(getDoc(doc(customer, 'Bookings', 'b1')));
  });

  it('lets the assigned partner read it', async () => {
    await assertSucceeds(getDoc(doc(partner, 'Bookings', 'b1')));
  });

  it('stops an unrelated user reading it', async () => {
    await assertFails(getDoc(doc(other, 'Bookings', 'b1')));
  });

  it('stops a user creating a booking in someone else name', async () => {
    await assertFails(setDoc(doc(customer, 'Bookings', 'b3'), { userId: OTHER }));
  });
});

// ---------------------------------------------------------------------------
describe('money — the Q5 findings', () => {
  it('lets a partner raise a withdrawal for the fixed amount', async () => {
    await assertSucceeds(
      addDoc(collection(partner, 'cashback'), {
        authId: PARTNER, amount: 100, status: 'requested', paymentMethod: 'upi',
      }),
    );
  });

  it('BLOCKS an arbitrary withdrawal amount', async () => {
    await assertFails(
      addDoc(collection(partner, 'cashback'), {
        authId: PARTNER, amount: 500000, status: 'requested',
      }),
    );
  });

  it('BLOCKS self-approving a withdrawal', async () => {
    await assertFails(
      addDoc(collection(partner, 'cashback'), {
        authId: PARTNER, amount: 100, status: 'approved',
      }),
    );
  });

  it('BLOCKS raising a withdrawal in someone else name', async () => {
    await assertFails(
      addDoc(collection(partner, 'cashback'), {
        authId: 'victim-uid', amount: 100, status: 'requested',
      }),
    );
  });

  it('BLOCKS amending an existing withdrawal', async () => {
    await assertFails(updateDoc(doc(partner, 'cashback', 'c1'), { status: 'approved' }));
  });

  it('stops anyone else reading a partner UPI details', async () => {
    await assertFails(getDoc(doc(other, 'cashback', 'c1')));
  });

  it('BLOCKS a device writing an invoice', async () => {
    await assertFails(setDoc(doc(partner, 'invoices', 'i2'), { authId: PARTNER, total: 1 }));
  });
});

// ---------------------------------------------------------------------------
describe('partner self-dealing', () => {
  it('BLOCKS a partner approving themselves', async () => {
    await assertFails(updateDoc(doc(partner, 'servicemen', PARTNER), { approvalStatus: 'approved' }));
  });

  it('BLOCKS a partner editing their own rating', async () => {
    await assertFails(updateDoc(doc(partner, 'servicemen', PARTNER), { rating: 5 }));
  });

  it('allows a partner to edit harmless profile fields', async () => {
    await assertSucceeds(updateDoc(doc(partner, 'servicemen', PARTNER), { name: 'Partner A2' }));
  });

  it('BLOCKS any client writing servicemenStats (Q4 — server-computed)', async () => {
    await assertFails(setDoc(doc(partner, 'servicemenStats', PARTNER), { jobs: 9999 }));
    await assertFails(setDoc(doc(admin, 'servicemenStats', PARTNER), { jobs: 9999 }));
  });

  it('still lets anyone read partner stats', async () => {
    await assertSucceeds(getDoc(doc(anon, 'servicemenStats', PARTNER)));
  });
});

// ---------------------------------------------------------------------------
describe('reviews — public read, authored once (Q3)', () => {
  it('lets anyone read reviews', async () => {
    await assertSucceeds(getDoc(doc(anon, 'reviews', 'r1')));
  });

  it('lets a customer write their own review', async () => {
    await assertSucceeds(addDoc(collection(customer, 'reviews'), { userId: CUSTOMER, stars: 4 }));
  });

  it('BLOCKS writing a review in someone else name', async () => {
    await assertFails(addDoc(collection(customer, 'reviews'), { userId: OTHER, stars: 1 }));
  });

  it('BLOCKS editing a review after the fact', async () => {
    await assertFails(updateDoc(doc(customer, 'reviews', 'r1'), { stars: 1 }));
  });
});

// ---------------------------------------------------------------------------
describe('live location (Q6)', () => {
  const path = `users/${CUSTOMER}/Bookings/b1/live/position`;

  it('lets a partner write a plausible position', async () => {
    await assertSucceeds(setDoc(doc(partner, path), { latitude: 17.68, longitude: 83.21 }));
  });

  it('rejects a non-numeric position', async () => {
    await assertFails(setDoc(doc(partner, path), { latitude: 'here', longitude: 'there' }));
  });

  it('rejects an out-of-range position', async () => {
    await assertFails(setDoc(doc(partner, path), { latitude: 999, longitude: 999 }));
  });

  it('lets the booking customer read it', async () => {
    await assertSucceeds(getDoc(doc(customer, path)));
  });

  it('stops an unrelated user tracking them', async () => {
    await assertFails(getDoc(doc(other, path)));
  });

  it('nobody may delete position history', async () => {
    await assertFails(deleteDoc(doc(partner, path)));
  });
});

// ---------------------------------------------------------------------------
describe('admin surface', () => {
  it('denies a normal user reading admin records', async () => {
    await assertFails(getDoc(doc(customer, 'admins', 'a1')));
  });

  it('denies a plain admin reading admin records (super admin only)', async () => {
    await assertFails(getDoc(doc(admin, 'admins', 'a1')));
  });

  it('allows a super admin', async () => {
    await assertSucceeds(getDoc(doc(superAdmin, 'admins', 'a1')));
  });

  it('BLOCKS creating an admin with a plaintext password field', async () => {
    await assertFails(setDoc(doc(superAdmin, 'admins', 'a2'), { username: 'x', password: 'hunter2' }));
  });

  it('allows creating an admin without one', async () => {
    await assertSucceeds(setDoc(doc(superAdmin, 'admins', 'a3'), { username: 'x', role: 'admin' }));
  });
});

// ---------------------------------------------------------------------------
describe('both deletion queues stay usable (Q7)', () => {
  it('a customer can file an account deletion request', async () => {
    await assertSucceeds(addDoc(collection(customer, 'accountDeletionRequests'), { userId: CUSTOMER }));
  });

  it('a partner can file one in the partner queue', async () => {
    await assertSucceeds(addDoc(collection(partner, 'deletionRequests'), { authId: PARTNER }));
  });
});

// ---------------------------------------------------------------------------
describe('unknown collections are denied by default', () => {
  it('denies a collection nobody designed a rule for', async () => {
    await assertFails(getDoc(doc(admin, 'some_new_collection', 'x')));
    await assertFails(setDoc(doc(customer, 'some_new_collection', 'x'), { a: 1 }));
  });
});
