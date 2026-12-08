/**
 * Admin repository — port plus an in-memory implementation.
 *
 * The Firestore adapter comes next; the port exists first so the routes and
 * their tests do not depend on a live database. plan.md §3.5 makes Postgres
 * the system of record from Phase 3, and this interface is what will change
 * when that happens — nothing above it.
 */

import type {
  AdminCustomer, AdminPartner, AdminBooking, AdminReview, AdminAssistance,
  AdminReferral, AdminCashback, AdminArea, AdminProfession, AdminPartnerStats,
} from '@eco/contracts';

export interface AdminListOpts {
  readonly limit: number;
  readonly cursor?: string | undefined;
  readonly search?: string | undefined;
  readonly status?: string | undefined;
  readonly city?: string | undefined;
}

export interface AdminPage<T> {
  readonly data: T[];
  readonly page: { nextCursor: string | null; hasMore: boolean };
}

export interface PartnerApprovalInput {
  readonly decision: 'approved' | 'rejected' | 'needs_changes';
  readonly note?: string;
  readonly actorUid: string;
}

export interface AdminKpis {
  customers: number;
  partners: number;
  partnersPendingApproval: number;
  bookingsToday: number;
  asOf: string;
}

export interface AuditEntry {
  readonly action: string;
  readonly targetId: string;
  readonly actorUid: string;
  readonly at: string;
  readonly detail?: Record<string, unknown>;
}

export interface AdminRepository {
  listCustomers(opts: AdminListOpts): Promise<AdminPage<AdminCustomer>>;
  getCustomer(id: string): Promise<AdminCustomer | null>;
  updateCustomer(id: string, patch: Partial<Pick<AdminCustomer, 'name' | 'city' | 'blocked'>>): Promise<AdminCustomer | null>;
  listPartners(opts: AdminListOpts): Promise<AdminPage<AdminPartner>>;
  getPartner(id: string): Promise<AdminPartner | null>;
  setPartnerApproval(id: string, input: PartnerApprovalInput): Promise<AdminPartner | null>;
  deleteCustomer(id: string, actorUid: string): Promise<boolean>;

  updatePartner(id: string, patch: { name?: string; profession?: string; areas?: string[] }): Promise<AdminPartner | null>;
  deletePartner(id: string, actorUid: string): Promise<boolean>;
  setPartnerFlag(id: string, input: { flagged: boolean; reason?: string; actorUid: string }): Promise<AdminPartner | null>;
  requestPartnerCorrections(id: string, input: { fields: string[]; note?: string; actorUid: string }): Promise<AdminPartner | null>;
  partnerBookings(id: string, opts: AdminListOpts): Promise<AdminPage<AdminBooking>>;
  partnerReviews(id: string, opts: AdminListOpts): Promise<AdminPage<AdminReview>>;
  partnerStats(id: string): Promise<AdminPartnerStats | null>;

  listBookings(opts: AdminListOpts): Promise<AdminPage<AdminBooking>>;

  listAssistance(opts: AdminListOpts): Promise<AdminPage<AdminAssistance>>;
  resolveAssistance(id: string, input: { note?: string; actorUid: string }): Promise<AdminAssistance | null>;

  listAreas(opts: AdminListOpts): Promise<AdminPage<AdminArea>>;
  createArea(input: { name: string; city?: string; active: boolean }): Promise<AdminArea>;
  updateArea(id: string, input: { name: string; city?: string; active: boolean }): Promise<AdminArea | null>;
  deleteArea(id: string, actorUid: string): Promise<boolean>;

  listProfessions(opts: AdminListOpts): Promise<AdminPage<AdminProfession>>;
  createProfession(input: { name: string; categoryId?: string; active: boolean }): Promise<AdminProfession>;
  updateProfession(id: string, input: { name: string; categoryId?: string; active: boolean }): Promise<AdminProfession | null>;
  deleteProfession(id: string, actorUid: string): Promise<boolean>;

  listReferrals(opts: AdminListOpts): Promise<AdminPage<AdminReferral>>;
  decideReferral(id: string, input: { decision: 'approved' | 'declined'; note?: string; actorUid: string }): Promise<AdminReferral | null>;

  listCashback(opts: AdminListOpts): Promise<AdminPage<AdminCashback>>;
  setCashbackStatus(id: string, input: { status: string; note?: string; actorUid: string }): Promise<AdminCashback | null>;

  kpis(): Promise<AdminKpis>;
}

function paginate<T extends { id: string }>(rows: T[], opts: AdminListOpts): AdminPage<T> {
  const sorted = [...rows].sort((a, b) => a.id.localeCompare(b.id));
  const start = opts.cursor ? sorted.findIndex((r) => r.id === opts.cursor) + 1 : 0;
  const slice = sorted.slice(start, start + opts.limit + 1);
  const hasMore = slice.length > opts.limit;
  const data = hasMore ? slice.slice(0, opts.limit) : slice;
  return { data, page: { nextCursor: hasMore ? (data.at(-1)?.id ?? null) : null, hasMore } };
}

export class MemoryAdminRepository implements AdminRepository {
  private customers: AdminCustomer[];
  private partners: AdminPartner[];
  /** Every approval decision, so the audit trail can be asserted in tests. */
  readonly approvals: Array<{ id: string } & PartnerApprovalInput> = [];

  private bookings: AdminBooking[];
  private reviews: AdminReview[];
  private assistance: AdminAssistance[];
  private areas: AdminArea[];
  private professions: AdminProfession[];
  private referrals: AdminReferral[];
  private cashback: AdminCashback[];

  constructor(seed: {
    customers?: AdminCustomer[]; partners?: AdminPartner[]; bookings?: AdminBooking[];
    reviews?: AdminReview[]; assistance?: AdminAssistance[]; areas?: AdminArea[];
    professions?: AdminProfession[]; referrals?: AdminReferral[]; cashback?: AdminCashback[];
  } = {}) {
    this.customers = [...(seed.customers ?? [])];
    this.partners = [...(seed.partners ?? [])];
    this.bookings = [...(seed.bookings ?? [])];
    this.reviews = [...(seed.reviews ?? [])];
    this.assistance = [...(seed.assistance ?? [])];
    this.areas = [...(seed.areas ?? [])];
    this.professions = [...(seed.professions ?? [])];
    this.referrals = [...(seed.referrals ?? [])];
    this.cashback = [...(seed.cashback ?? [])];
  }

  async listCustomers(opts: AdminListOpts): Promise<AdminPage<AdminCustomer>> {
    let rows = this.customers;
    if (opts.city) rows = rows.filter((c) => c.city === opts.city);
    if (opts.search) {
      const n = opts.search.toLowerCase();
      rows = rows.filter((c) => c.name.toLowerCase().includes(n));
    }
    return paginate(rows, opts);
  }

  async getCustomer(id: string): Promise<AdminCustomer | null> {
    return this.customers.find((c) => c.id === id) ?? null;
  }

  async updateCustomer(
    id: string,
    patch: Partial<Pick<AdminCustomer, 'name' | 'city' | 'blocked'>>,
  ): Promise<AdminCustomer | null> {
    const index = this.customers.findIndex((c) => c.id === id);
    if (index === -1) return null;
    const next = { ...(this.customers[index] as AdminCustomer), ...patch };
    this.customers[index] = next;
    return next;
  }

  async listPartners(opts: AdminListOpts): Promise<AdminPage<AdminPartner>> {
    let rows = this.partners;
    if (opts.status) rows = rows.filter((p) => p.approvalStatus === opts.status);
    if (opts.search) {
      const n = opts.search.toLowerCase();
      rows = rows.filter((p) => p.name.toLowerCase().includes(n));
    }
    return paginate(rows, opts);
  }

  async getPartner(id: string): Promise<AdminPartner | null> {
    return this.partners.find((p) => p.id === id) ?? null;
  }

  async setPartnerApproval(id: string, input: PartnerApprovalInput): Promise<AdminPartner | null> {
    const index = this.partners.findIndex((p) => p.id === id);
    if (index === -1) return null;
    const next = { ...(this.partners[index] as AdminPartner), approvalStatus: input.decision };
    this.partners[index] = next;
    this.approvals.push({ id, ...input });
    return next;
  }


  // --- audit -----------------------------------------------------------------
  // plan.md 3.6: "Every admin mutation writes an immutable audit row: actor,
  // role, IP, resource, before/after diff." The legacy API recorded nothing.
  readonly audit: AuditEntry[] = [];

  private record(action: string, targetId: string, actorUid: string, detail?: Record<string, unknown>): void {
    this.audit.push({ action, targetId, actorUid, at: new Date().toISOString(), ...(detail ? { detail } : {}) });
  }

  async deleteCustomer(id: string, actorUid: string): Promise<boolean> {
    const before = this.customers.length;
    this.customers = this.customers.filter((c) => c.id !== id);
    const removed = this.customers.length < before;
    if (removed) this.record('customer.delete', id, actorUid);
    return removed;
  }

  async updatePartner(id: string, patch: { name?: string; profession?: string; areas?: string[] }): Promise<AdminPartner | null> {
    const i = this.partners.findIndex((p) => p.id === id);
    if (i === -1) return null;
    const next = { ...(this.partners[i] as AdminPartner), ...patch };
    this.partners[i] = next;
    return next;
  }

  async deletePartner(id: string, actorUid: string): Promise<boolean> {
    const before = this.partners.length;
    this.partners = this.partners.filter((p) => p.id !== id);
    const removed = this.partners.length < before;
    if (removed) this.record('partner.delete', id, actorUid);
    return removed;
  }

  async setPartnerFlag(id: string, input: { flagged: boolean; reason?: string; actorUid: string }): Promise<AdminPartner | null> {
    const found = this.partners.find((p) => p.id === id);
    if (!found) return null;
    this.record('partner.flag', id, input.actorUid, { flagged: input.flagged });
    return found;
  }

  async requestPartnerCorrections(id: string, input: { fields: string[]; note?: string; actorUid: string }): Promise<AdminPartner | null> {
    const i = this.partners.findIndex((p) => p.id === id);
    if (i === -1) return null;
    const next = { ...(this.partners[i] as AdminPartner), approvalStatus: 'needs_changes' as const };
    this.partners[i] = next;
    this.record('partner.corrections', id, input.actorUid, { fields: input.fields });
    return next;
  }

  async partnerBookings(id: string, opts: AdminListOpts): Promise<AdminPage<AdminBooking>> {
    return paginate(this.bookings.filter((b) => b.partnerId === id), opts);
  }

  async partnerReviews(id: string, opts: AdminListOpts): Promise<AdminPage<AdminReview>> {
    return paginate(this.reviews.filter((r) => r.partnerId === id), opts);
  }

  async partnerStats(id: string): Promise<AdminPartnerStats | null> {
    if (!this.partners.some((p) => p.id === id)) return null;
    const mine = this.bookings.filter((b) => b.partnerId === id);
    const reviews = this.reviews.filter((r) => r.partnerId === id);
    const rated = reviews.filter((r) => typeof r.stars === 'number');
    return {
      partnerId: id,
      bookingsTotal: mine.length,
      bookingsCompleted: mine.filter((b) => b.status === 'COMPLETED').length,
      // Computed here, never read from a client-written field: the partner app
      // can write servicemenStats today (access-matrix.md Q4).
      rating: rated.length ? rated.reduce((a, r) => a + (r.stars as number), 0) / rated.length : null,
      reviewCount: reviews.length,
    };
  }

  async listBookings(opts: AdminListOpts): Promise<AdminPage<AdminBooking>> {
    let rows = this.bookings;
    if (opts.status) rows = rows.filter((b) => b.status === opts.status);
    return paginate(rows, opts);
  }

  async listAssistance(opts: AdminListOpts): Promise<AdminPage<AdminAssistance>> {
    let rows = this.assistance;
    if (opts.status) rows = rows.filter((a) => a.status === opts.status);
    return paginate(rows, opts);
  }

  async resolveAssistance(id: string, input: { note?: string; actorUid: string }): Promise<AdminAssistance | null> {
    const i = this.assistance.findIndex((a) => a.id === id);
    if (i === -1) return null;
    const next = { ...(this.assistance[i] as AdminAssistance), status: 'resolved' as const };
    this.assistance[i] = next;
    this.record('assistance.resolve', id, input.actorUid);
    return next;
  }

  async listAreas(opts: AdminListOpts): Promise<AdminPage<AdminArea>> {
    return paginate(this.areas, opts);
  }

  async createArea(input: { name: string; city?: string; active: boolean }): Promise<AdminArea> {
    const area: AdminArea = { id: `area_${this.areas.length + 1}`, name: input.name, city: input.city ?? null, active: input.active };
    this.areas.push(area);
    return area;
  }

  async updateArea(id: string, input: { name: string; city?: string; active: boolean }): Promise<AdminArea | null> {
    const i = this.areas.findIndex((a) => a.id === id);
    if (i === -1) return null;
    const next: AdminArea = { id, name: input.name, city: input.city ?? null, active: input.active };
    this.areas[i] = next;
    return next;
  }

  async deleteArea(id: string, actorUid: string): Promise<boolean> {
    const before = this.areas.length;
    this.areas = this.areas.filter((a) => a.id !== id);
    const removed = this.areas.length < before;
    if (removed) this.record('area.delete', id, actorUid);
    return removed;
  }

  async listProfessions(opts: AdminListOpts): Promise<AdminPage<AdminProfession>> {
    return paginate(this.professions, opts);
  }

  async createProfession(input: { name: string; categoryId?: string; active: boolean }): Promise<AdminProfession> {
    const row: AdminProfession = { id: `prof_${this.professions.length + 1}`, name: input.name, categoryId: input.categoryId ?? null, active: input.active };
    this.professions.push(row);
    return row;
  }

  async updateProfession(id: string, input: { name: string; categoryId?: string; active: boolean }): Promise<AdminProfession | null> {
    const i = this.professions.findIndex((p) => p.id === id);
    if (i === -1) return null;
    const next: AdminProfession = { id, name: input.name, categoryId: input.categoryId ?? null, active: input.active };
    this.professions[i] = next;
    return next;
  }

  async deleteProfession(id: string, actorUid: string): Promise<boolean> {
    const before = this.professions.length;
    this.professions = this.professions.filter((p) => p.id !== id);
    const removed = this.professions.length < before;
    if (removed) this.record('profession.delete', id, actorUid);
    return removed;
  }

  async listReferrals(opts: AdminListOpts): Promise<AdminPage<AdminReferral>> {
    let rows = this.referrals;
    if (opts.status) rows = rows.filter((r) => r.status === opts.status);
    return paginate(rows, opts);
  }

  async decideReferral(id: string, input: { decision: 'approved' | 'declined'; note?: string; actorUid: string }): Promise<AdminReferral | null> {
    const i = this.referrals.findIndex((r) => r.id === id);
    if (i === -1) return null;
    const next = { ...(this.referrals[i] as AdminReferral), status: input.decision };
    this.referrals[i] = next;
    this.record('referral.decide', id, input.actorUid, { decision: input.decision });
    return next;
  }

  async listCashback(opts: AdminListOpts): Promise<AdminPage<AdminCashback>> {
    let rows = this.cashback;
    if (opts.status) rows = rows.filter((c) => c.status === opts.status);
    return paginate(rows, opts);
  }

  async setCashbackStatus(id: string, input: { status: string; note?: string; actorUid: string }): Promise<AdminCashback | null> {
    const i = this.cashback.findIndex((c) => c.id === id);
    if (i === -1) return null;
    const next = { ...(this.cashback[i] as AdminCashback), status: input.status };
    this.cashback[i] = next;
    // Money moves on this one. The actor is always recorded.
    this.record('cashback.status', id, input.actorUid, { status: input.status });
    return next;
  }

  async kpis(): Promise<AdminKpis> {
    return {
      customers: this.customers.length,
      partners: this.partners.length,
      partnersPendingApproval: this.partners.filter((p) => p.approvalStatus === 'pending').length,
      bookingsToday: 0,
      asOf: new Date().toISOString(),
    };
  }
}
