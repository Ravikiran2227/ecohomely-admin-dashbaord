/**
 * Money — integer paise only.
 *
 * plan.md §3.3: "money as integer paise + currency code. Never floats."
 *
 * The legacy code stores rupee amounts as JS numbers (e.g. the ₹100 withdrawal
 * in the partner app). Floating point cannot represent 0.1 exactly, so repeated
 * arithmetic drifts — which is how ledgers end up a few paise out and nobody can
 * explain why. Integers make that impossible by construction.
 */

export type Currency = 'INR';

/** A monetary amount. `amount` is always the minor unit (paise for INR). */
export interface Money {
  readonly amount: number;
  readonly currency: Currency;
}

export class MoneyError extends Error {
  override readonly name = 'MoneyError';
}

function assertSafe(amount: number): void {
  if (!Number.isInteger(amount)) {
    throw new MoneyError(`Money must be an integer number of paise, got ${amount}`);
  }
  if (!Number.isSafeInteger(amount)) {
    throw new MoneyError(`Money amount is outside the safe integer range: ${amount}`);
  }
}

export function paise(amount: number): Money {
  assertSafe(amount);
  return { amount, currency: 'INR' };
}

/** Build from rupees. Rejects fractions finer than a paisa rather than rounding silently. */
export function rupees(value: number): Money {
  const scaled = Math.round(value * 100);
  if (Math.abs(value * 100 - scaled) > 1e-6) {
    throw new MoneyError(`${value} rupees is not a whole number of paise`);
  }
  return paise(scaled);
}

function sameCurrency(a: Money, b: Money): void {
  if (a.currency !== b.currency) {
    throw new MoneyError(`Cannot combine ${a.currency} with ${b.currency}`);
  }
}

export function add(a: Money, b: Money): Money {
  sameCurrency(a, b);
  return paise(a.amount + b.amount);
}

export function subtract(a: Money, b: Money): Money {
  sameCurrency(a, b);
  return paise(a.amount - b.amount);
}

export function multiply(a: Money, factor: number): Money {
  if (!Number.isFinite(factor)) throw new MoneyError(`Invalid factor ${factor}`);
  return paise(Math.round(a.amount * factor));
}

/**
 * Split an amount into n parts that sum EXACTLY to the original.
 * Remainder paise go to the earliest parts — the standard approach for
 * commission splits, where losing a paisa per booking is a reconciliation bug.
 */
export function allocate(total: Money, parts: number): Money[] {
  if (!Number.isInteger(parts) || parts < 1) {
    throw new MoneyError(`parts must be a positive integer, got ${parts}`);
  }
  const base = Math.trunc(total.amount / parts);
  let remainder = total.amount - base * parts;
  const out: Money[] = [];
  for (let i = 0; i < parts; i += 1) {
    const extra = remainder > 0 ? 1 : remainder < 0 ? -1 : 0;
    if (extra !== 0) remainder -= extra;
    out.push(paise(base + extra));
  }
  return out;
}

export function isZero(a: Money): boolean {
  return a.amount === 0;
}

export function compare(a: Money, b: Money): -1 | 0 | 1 {
  sameCurrency(a, b);
  return a.amount < b.amount ? -1 : a.amount > b.amount ? 1 : 0;
}

/** Display only. Never parse this back — keep the Money value. */
export function format(a: Money): string {
  const sign = a.amount < 0 ? '-' : '';
  const abs = Math.abs(a.amount);
  const whole = Math.trunc(abs / 100);
  const frac = String(abs % 100).padStart(2, '0');
  return `${sign}₹${whole.toLocaleString('en-IN')}.${frac}`;
}
