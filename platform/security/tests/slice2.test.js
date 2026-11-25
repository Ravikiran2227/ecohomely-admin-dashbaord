import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { initializeTestEnvironment, assertFails, assertSucceeds } from '@firebase/rules-unit-testing';
import { doc, getDoc, setDoc } from 'firebase/firestore';
import { beforeAll, afterAll, describe, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const rules = readFileSync(join(here, '..', 'firestore.rules.slice2'), 'utf8');

let env;
let db;

beforeAll(async () => {
  env = await initializeTestEnvironment({ projectId: 'eco-slice2', firestore: { rules } });
  db = env.unauthenticatedContext().firestore();
});

afterAll(async () => {
  await env?.cleanup();
});

const CATALOGUE = [
  'offers',
  'couponCodes',
  'instantServicePacks',
  'instantServiceProfessions',
  'instantConfig',
];

describe('slice 2 — catalogue is readable but not writable', () => {
  for (const name of CATALOGUE) {
    it(`still allows reading ${name} (apps depend on this)`, async () => {
      await assertSucceeds(getDoc(doc(db, name, 'sample')));
    });

    it(`denies writing ${name}`, async () => {
      await assertFails(setDoc(doc(db, name, 'sample'), { price: 1 }));
    });
  }
});

describe('slice 2 — still carries slice 1 locks', () => {
  it('denies reading otp_verifications', async () => {
    await assertFails(getDoc(doc(db, 'otp_verifications', '+919876543210')));
  });

  it('denies writing devices', async () => {
    await assertFails(setDoc(doc(db, 'devices', 'd1'), { token: 'x' }));
  });
});

describe('slice 2 — deliberately excluded collections still work', () => {
  // Each of these would break something if frozen. The exclusions are
  // documented at the top of firestore.rules.slice2.
  it('app_config stays writable (dashboard writes it via the controlVersions alias)', async () => {
    await assertSucceeds(setDoc(doc(db, 'app_config', 'version_control_user'), { v: 1 }));
  });

  it('areaNames stays writable (the partner app creates these)', async () => {
    await assertSucceeds(setDoc(doc(db, 'areaNames', 'a1'), { name: 'Area A' }));
  });

  it('announcements stays writable (the dashboard publishes these)', async () => {
    await assertSucceeds(setDoc(doc(db, 'announcements', 'n1'), { title: 'Hello' }));
  });

  it('cashback stays writable (locking it needs the auth work first)', async () => {
    await assertSucceeds(setDoc(doc(db, 'cashback', 'c1'), { authId: 'u1', amount: 100 }));
  });
});
