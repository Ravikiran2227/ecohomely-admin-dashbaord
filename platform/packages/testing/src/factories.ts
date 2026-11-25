/**
 * Test factories. plan.md §6: "Test data is synthetic only (factories in
 * @eco/testing); production extracts are never used in tests or local
 * development."
 *
 * That rule is not bureaucratic here. The audit found customer records, phone
 * numbers, Aadhaar documents and bank account numbers in a world-readable
 * database. Copying any of that into a fixture file would spread the exposure
 * into git history, CI logs and every developer's laptop — places no security
 * rule can reach.
 *
 * Every value below is invented. Phone numbers use the +91 99999 block, which
 * is reserved for testing and routes nowhere.
 */

import { prefixedId, IdPrefix } from '@eco/core';

let counter = 0;
const next = () => (counter += 1);

/** Reset between tests so ids are deterministic within a file. */
export function resetFactories(): void {
  counter = 0;
}

export interface CustomerFixture {
  id: string;
  name: string;
  phoneNumber: string;
  email: string;
  createdAt: string;
}

export function makeCustomer(overrides: Partial<CustomerFixture> = {}): CustomerFixture {
  const n = next();
  return {
    id: prefixedId(IdPrefix.customer),
    name: `Customer ${n}`,
    // Reserved test range. Never a real subscriber.
    phoneNumber: `+9199999${String(n).padStart(5, '0')}`,
    email: `customer${n}@example.invalid`,
    createdAt: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

export interface PartnerFixture {
  id: string;
  name: string;
  phoneNumber: string;
  approvalStatus: 'pending' | 'approved' | 'rejected';
  rating: number;
  areas: string[];
  createdAt: string;
}

export function makePartner(overrides: Partial<PartnerFixture> = {}): PartnerFixture {
  const n = next();
  return {
    id: prefixedId(IdPrefix.partner),
    name: `Partner ${n}`,
    phoneNumber: `+9199998${String(n).padStart(5, '0')}`,
    approvalStatus: 'pending',
    rating: 0,
    areas: ['AREA_TEST'],
    createdAt: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

export interface BookingFixture {
  id: string;
  userId: string;
  servicemanId: string;
  status: 'PENDING' | 'ACCEPTED' | 'IN_PROGRESS' | 'COMPLETED' | 'CANCELLED';
  /** Integer paise, never a float. */
  visitCharge: number;
  createdAt: string;
}

export function makeBooking(overrides: Partial<BookingFixture> = {}): BookingFixture {
  return {
    id: prefixedId(IdPrefix.booking),
    userId: prefixedId(IdPrefix.customer),
    servicemanId: prefixedId(IdPrefix.partner),
    status: 'PENDING',
    visitCharge: 9900,
    createdAt: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

export interface WithdrawalFixture {
  authId: string;
  amount: number;
  status: 'requested' | 'approved' | 'rejected' | 'paid';
  paymentMethod: 'upi' | 'bank';
  createdAt: string;
}

/**
 * A cashback / withdrawal request.
 *
 * Deliberately carries NO bank account number or UPI id, even a fake one — the
 * real documents do, and a fixture that mirrors them invites someone to paste
 * a real value in "just to reproduce the bug".
 */
export function makeWithdrawal(overrides: Partial<WithdrawalFixture> = {}): WithdrawalFixture {
  return {
    authId: prefixedId(IdPrefix.partner),
    amount: 10000,
    status: 'requested',
    paymentMethod: 'upi',
    createdAt: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

export interface CategoryFixture {
  id: string;
  name: string;
  slug: string;
  active: boolean;
  sortOrder: number;
}

export function makeCategory(overrides: Partial<CategoryFixture> = {}): CategoryFixture {
  const n = next();
  return {
    id: `cat_${n}`,
    name: `Category ${n}`,
    slug: `category-${n}`,
    active: true,
    sortOrder: n,
    ...overrides,
  };
}
