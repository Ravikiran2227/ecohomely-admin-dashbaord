/**
 * Firebase adapters: custom-token minting and the user directory.
 *
 * The directory is the riskiest code in the identity module. security/
 * AUTH-DESIGN.md: "The custom token MUST mint the SAME uid, or every existing
 * user appears to be a brand-new person with no bookings, no history and no
 * wallet." Firestore keys documents by that id, so a wrong id here silently
 * orphans a real customer's data.
 *
 * Everything below is therefore written to find an existing record first and
 * only create as a last resort.
 */

import { getApps, initializeApp, applicationDefault, cert, type App } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import { AppError } from '@eco/core';
import type { Role } from '@eco/contracts';
import type { DirectoryUser, TokenMinter, UserDirectory } from '../ports.js';

export interface FirebaseAdapterConfig {
  readonly projectId: string;
  /** Omit to use Workload Identity / ADC, which is what §3.7 requires in prod. */
  readonly serviceAccountJson?: string;
}

export function initFirebase(config: FirebaseAdapterConfig): App {
  const existing = getApps();
  if (existing.length > 0) return existing[0] as App;

  if (config.serviceAccountJson) {
    // Only for local development. In prod the credential comes from Workload
    // Identity and no key file exists — that is the point of §3.7.
    return initializeApp({
      credential: cert(JSON.parse(config.serviceAccountJson) as Record<string, unknown>),
      projectId: config.projectId,
    });
  }

  return initializeApp({ credential: applicationDefault(), projectId: config.projectId });
}

export class FirebaseTokenMinter implements TokenMinter {
  constructor(private readonly app: App) {}

  async mintCustomToken(
    uid: string,
    claims: Readonly<Record<string, unknown>>,
  ): Promise<string> {
    try {
      // Firebase caps custom claims at 1000 bytes. Exceeding it throws at mint
      // time, which would break login for exactly the scoped admins who have
      // the most areas — so check here with a clear message.
      const size = Buffer.byteLength(JSON.stringify(claims), 'utf8');
      if (size > 900) {
        throw new AppError('INTERNAL', 500, `Custom claims too large (${size} bytes, limit 1000)`);
      }
      return await getAuth(this.app).createCustomToken(uid, claims);
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw AppError.upstream('Could not mint an authentication token', error);
    }
  }
}

/**
 * Collections that may hold a person, in priority order.
 *
 * These are the alias names recorded in access-matrix.md F7. The dashboard's
 * COLLECTION_ALIASES map proves data really does live under more than one, so
 * looking in only `users` would miss partners entirely.
 */
const CUSTOMER_COLLECTIONS = ['users', 'customers'] as const;
const PARTNER_COLLECTIONS = ['servicemen', 'workers'] as const;

/** Field names a phone number has been stored under across the codebase. */
const PHONE_FIELDS = ['phoneNumber', 'phone', 'mobile', 'mobileNumber'] as const;

export interface DirectoryOptions {
  /**
   * When false (the default), a phone number with no existing record is
   * REJECTED rather than silently creating one.
   *
   * Registration is a deliberate flow with consent and profile capture. An
   * auth endpoint that creates users as a side effect makes the user table a
   * function of who has guessed a phone number.
   */
  readonly allowCreate?: boolean;
}

export class FirestoreUserDirectory implements UserDirectory {
  private readonly db: Firestore;

  constructor(app: App, private readonly options: DirectoryOptions = {}) {
    this.db = getFirestore(app);
  }

  async findOrCreateByPhone(phone: string): Promise<DirectoryUser> {
    const found = await this.searchByPhone(phone);
    if (found) return found;

    if (!this.options.allowCreate) {
      throw AppError.notFound('No account for this number');
    }

    // Let Firestore allocate the id so it matches the shape of every existing
    // document. Never derive an id from the phone number: that would make the
    // id itself personal data and enumerable, which is how `otp_verifications`
    // became exploitable.
    const ref = this.db.collection('users').doc();
    const now = new Date().toISOString();
    await ref.set({ phoneNumber: phone, createdAt: now, source: 'api-auth' });

    return { id: ref.id, phone, role: 'customer', mpinHash: null, areas: [], cities: [] };
  }

  async findById(userId: string): Promise<DirectoryUser | null> {
    for (const collection of [...CUSTOMER_COLLECTIONS, ...PARTNER_COLLECTIONS]) {
      const snapshot = await this.db.collection(collection).doc(userId).get();
      if (snapshot.exists) {
        return this.toDirectoryUser(
          snapshot.id,
          snapshot.data() ?? {},
          (PARTNER_COLLECTIONS as readonly string[]).includes(collection),
        );
      }
    }
    return null;
  }

  async setMpinHash(userId: string, hash: string): Promise<void> {
    for (const collection of [...CUSTOMER_COLLECTIONS, ...PARTNER_COLLECTIONS]) {
      const ref = this.db.collection(collection).doc(userId);
      const snapshot = await ref.get();
      if (snapshot.exists) {
        // Writes `mpinHash`, NOT `mpin`. The plaintext field is left alone here
        // and removed by a separate, deliberate migration — this code path must
        // not be the thing that deletes user data.
        await ref.update({ mpinHash: hash, mpinUpdatedAt: new Date().toISOString() });
        return;
      }
    }
    throw AppError.notFound('User not found');
  }

  /**
   * Search every collection and phone-field combination.
   *
   * Partner collections are searched FIRST: a person present in both must be
   * treated as a partner, because the partner role is strictly more
   * privileged. Resolving the ambiguity the other way would silently demote
   * them and break their app.
   */
  private async searchByPhone(phone: string): Promise<DirectoryUser | null> {
    const variants = phoneVariants(phone);

    for (const collection of PARTNER_COLLECTIONS) {
      const hit = await this.queryCollection(collection, variants, true);
      if (hit) return hit;
    }
    for (const collection of CUSTOMER_COLLECTIONS) {
      const hit = await this.queryCollection(collection, variants, false);
      if (hit) return hit;
    }
    return null;
  }

  private async queryCollection(
    collection: string,
    variants: readonly string[],
    isPartner: boolean,
  ): Promise<DirectoryUser | null> {
    for (const field of PHONE_FIELDS) {
      for (const variant of variants) {
        const snapshot = await this.db
          .collection(collection)
          .where(field, '==', variant)
          .limit(2)
          .get();

        if (snapshot.empty) continue;

        if (snapshot.size > 1) {
          // Two accounts for one number is a data problem, not an auth
          // problem. Guessing which one to sign in to could hand someone
          // another person's bookings, so refuse and surface it.
          throw AppError.conflict(
            'Multiple accounts found for this number. Contact support.',
          );
        }

        const doc = snapshot.docs[0];
        if (!doc) continue;
        return this.toDirectoryUser(doc.id, doc.data(), isPartner);
      }
    }
    return null;
  }

  private toDirectoryUser(
    id: string,
    data: Record<string, unknown>,
    isPartner: boolean,
  ): DirectoryUser {
    const stored = String(data['role'] ?? '').toLowerCase();
    let role: Role = isPartner ? 'partner' : 'customer';
    if (stored === 'super_admin') role = 'super_admin';
    else if (stored === 'admin') role = 'admin';

    return {
      id,
      phone: String(
        data['phoneNumber'] ?? data['phone'] ?? data['mobile'] ?? data['mobileNumber'] ?? '',
      ),
      role,
      // Only `mpinHash` is read. The legacy plaintext `mpin` field is ignored
      // entirely — reading it would re-introduce F4 through the back door.
      mpinHash: typeof data['mpinHash'] === 'string' ? data['mpinHash'] : null,
      areas: Array.isArray(data['areas']) ? (data['areas'] as string[]) : [],
      cities: Array.isArray(data['cities']) ? (data['cities'] as string[]) : [],
    };
  }
}

/**
 * Phone numbers were stored inconsistently before E.164 was enforced.
 * A lookup that only tries one format will not find an existing customer, and
 * "not found" here means creating a duplicate account.
 */
export function phoneVariants(phone: string): readonly string[] {
  const e164 = phone.startsWith('+') ? phone : `+${phone}`;
  const digits = e164.replace(/^\+/, '');
  const national = digits.startsWith('91') ? digits.slice(2) : digits;

  return [...new Set([e164, digits, national, `+91${national}`, `91${national}`, `0${national}`])];
}
