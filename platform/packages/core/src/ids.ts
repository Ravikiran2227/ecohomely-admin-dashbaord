/**
 * ULID identifiers.
 *
 * plan.md §3.5: "Every table gets id (ULID)".
 *
 * ULIDs sort lexicographically by creation time, which matters here because
 * §3.3 mandates cursor pagination — "No offsets (Firestore/Postgres both punish
 * them)". A time-sortable id IS the cursor, so no extra ordering column is
 * needed. They are also URL-safe and leak no sequence count, unlike auto
 * integers.
 */

import { randomBytes } from 'node:crypto';

// Crockford base32: no I, L, O or U, so ids cannot be misread aloud or in logs.
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const ENCODING_LENGTH = ALPHABET.length;
const TIME_LENGTH = 10;
const RANDOM_LENGTH = 16;

function encodeTime(now: number): string {
  let time = now;
  let out = '';
  for (let i = TIME_LENGTH - 1; i >= 0; i -= 1) {
    const mod = time % ENCODING_LENGTH;
    out = ALPHABET[mod] + out;
    time = (time - mod) / ENCODING_LENGTH;
  }
  return out;
}

function encodeRandom(): string {
  const bytes = randomBytes(RANDOM_LENGTH);
  let out = '';
  for (let i = 0; i < RANDOM_LENGTH; i += 1) {
    out += ALPHABET[(bytes[i] as number) % ENCODING_LENGTH];
  }
  return out;
}

export function ulid(now: number = Date.now()): string {
  return encodeTime(now) + encodeRandom();
}

const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;

export function isUlid(value: string): boolean {
  return ULID_RE.test(value);
}

/**
 * Prefixed id, e.g. `bkg_01J...`. The prefix makes it obvious in a log or a
 * support ticket what kind of thing an id refers to, and makes passing a
 * booking id where a partner id was expected an immediately visible mistake.
 */
export function prefixedId(prefix: string, now?: number): string {
  return `${prefix}_${ulid(now)}`;
}

export const IdPrefix = {
  booking: 'bkg',
  customer: 'cus',
  partner: 'prt',
  listing: 'lst',
  invoice: 'inv',
  payment: 'pay',
  review: 'rev',
  thread: 'thr',
  message: 'msg',
  call: 'cal',
  admin: 'adm',
  device: 'dev',
} as const;
