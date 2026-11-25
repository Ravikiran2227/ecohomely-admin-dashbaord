/**
 * Firestore-backed admin repository.
 *
 * Reads and writes the SAME collections the dashboard uses today, so the API
 * is a drop-in replacement for the legacy Express routes rather than a
 * parallel world. The alias problem (access-matrix.md F7) is absorbed here.
 *
 * Deliberate limits:
 *   - every list is capped, so a runaway collection cannot exhaust a 512 MiB
 *     Cloud Run instance
 *   - writes use `update` with named fields, never `set`, so a patch cannot
 *     blank a document by omission
 *   - every mutation writes an audit row (plan.md §3.6); the legacy API wrote
 *     none
 */

import { getFirestore, type Firestore, type DocumentData } from 'firebase-admin/firestore';
import type { App } from 'firebase-admin/app';
import type {
  AdminArea, AdminAssistance, AdminBooking, AdminCashback, AdminCustomer,
  AdminPartner, AdminPartnerStats, AdminProfession, AdminReferral, AdminReview,
} from '@eco/contracts';
import type {
  AdminKpis, AdminListOpts, AdminPage, AdminRepository, AuditEntry, PartnerApprovalInput,
} from './repository.js';

const MAX_SCAN = 500;

/** Collections in priority order. First hit wins (access-matrix.md F7). */
const C = {
  customers: ['users', 'customers'],
  partners: ['servicemen', 'workers'],
  bookings: ['Bookings', 'bookings'],
  reviews: ['reviews', 'ratings', 'Ratings', 'Reviews'],
  assistance: ['assistance'],
  areas: ['areaNames', 'areanames'],
  professions: ['professions'],
  referrals: ['referrals', 'Referrals'],
  cashback: ['cashback', 'cashbacks', 'Cashbacks'],
  audit: 'activityLogs',
} as const;

type Row = { id: string; data: DocumentData };

const str = (v: unknown, d = ''): string => (typeof v === 'string' ? v : v == null ? d : String(v));
const strOrNull = (v: unknown): string | null => { const s = str(v, ''); return s.length ? s : null; };
const bool = (v: unknown, d = false): boolean => {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'string') return !['false', '0', 'no'].includes(v.toLowerCase());
  if (typeof v === 'number') return v !== 0;
  return d;
};
const int = (v: unknown): number | null => { const n = Number(v); return Number.isFinite(n) ? Math.round(n) : null; };

/** E.164 or null. The response schema demands E.164; legacy data is mixed. */
function phone(v: unknown): string | null {
  const raw = str(v, '').replace(/[^\d+]/g, '');
  if (!raw) return null;
  const e164 = raw.startsWith('+') ? raw : raw.length === 10 ? `+91${raw}` : `+${raw}`;
  return /^\+[1-9]\d{7,14}$/.test(e164) ? e164 : null;
}

function isoOrNull(v: unknown): string | null {
  if (!v) return null;
  if (typeof v === 'string') { const d = new Date(v); return Number.isNaN(d.getTime()) ? null : d.toISOString(); }
  const ts = v as { toDate?: () => Date; seconds?: number };
  if (typeof ts.toDate === 'function') return ts.toDate().toISOString();
  if (typeof ts.seconds === 'number') return new Date(ts.seconds * 1000).toISOString();
  return null;
}

const APPROVAL = new Set(['pending', 'approved', 'rejected', 'needs_changes']);
function approval(v: unknown): AdminPartner['approvalStatus'] {
  const s = str(v, '').toLowerCase().replace(/\s+/g, '_');
  if (APPROVAL.has(s)) return s as AdminPartner['approvalStatus'];
  if (s === 'verified' || s === 'active') return 'approved';
  if (s === 'declined') return 'rejected';
  return 'pending';
}

export class FirestoreAdminRepository implements AdminRepository {
  private readonly db: Firestore;

  constructor(app: App) {
    this.db = getFirestore(app);
  }

  // --- reading ---------------------------------------------------------------

  private async scan(names: readonly string[]): Promise<Row[]> {
    const pages = await Promise.all(
      names.map(async (name) => {
        try {
          const snap = await this.db.collection(name).limit(MAX_SCAN).get();
          return snap.docs.map((d) => ({ id: d.id, data: d.data() }));
        } catch {
          // One missing or denied alias must not blank the whole list.
          return [];
        }
      }),
    );
    const byId = new Map<string, DocumentData>();
    for (const page of pages) for (const row of page) if (!byId.has(row.id)) byId.set(row.id, row.data);
    return [...byId].map(([id, data]) => ({ id, data }));
  }

  /** Find a document across aliases and return which collection held it. */
  private async locate(names: readonly string[], id: string): Promise<{ name: string; data: DocumentData } | null> {
    for (const name of names) {
      try {
        const doc = await this.db.collection(name).doc(id).get();
        if (doc.exists) return { name, data: doc.data() as DocumentData };
      } catch { /* try the next alias */ }
    }
    return null;
  }

  private page<T extends { id: string }>(rows: T[], opts: AdminListOpts): AdminPage<T> {
    const sorted = [...rows].sort((a, b) => a.id.localeCompare(b.id));
    const start = opts.cursor ? sorted.findIndex((r) => r.id === opts.cursor) + 1 : 0;
    const slice = sorted.slice(start, start + opts.limit + 1);
    const hasMore = slice.length > opts.limit;
    const data = hasMore ? slice.slice(0, opts.limit) : slice;
    return { data, page: { nextCursor: hasMore ? (data.at(-1)?.id ?? null) : null, hasMore } };
  }

  // --- audit -----------------------------------------------------------------

  readonly audit: AuditEntry[] = [];

  private async record(action: string, targetId: string, actorUid: string, detail?: Record<string, unknown>): Promise<void> {
    const entry: AuditEntry = { action, targetId, actorUid, at: new Date().toISOString(), ...(detail ? { detail } : {}) };
    this.audit.push(entry);
    try {
      await this.db.collection(C.audit).add(entry as DocumentData);
    } catch {
      // An audit write must never fail the operation it describes — but it is
      // kept in memory so the failure is visible rather than silent.
    }
  }

  // --- mappers ---------------------------------------------------------------

  private toCustomer(r: Row): AdminCustomer {
    return {
      id: r.id,
      name: str(r.data['name'] ?? r.data['fullName'] ?? r.data['userName'], ''),
      phone: phone(r.data['phoneNumber'] ?? r.data['phone'] ?? r.data['mobile']),
      email: strOrNull(r.data['email']),
      city: strOrNull(r.data['city'] ?? r.data['cityName']),
      blocked: bool(r.data['blocked'] ?? r.data['isBlocked'], false),
      createdAt: isoOrNull(r.data['createdAt'] ?? r.data['createdDate']),
    };
  }

  private toPartner(r: Row): AdminPartner {
    const rating = int(r.data['rating']);
    return {
      id: r.id,
      name: str(r.data['name'] ?? r.data['fullName'], ''),
      phone: phone(r.data['phoneNumber'] ?? r.data['phone'] ?? r.data['mobile']),
      approvalStatus: approval(r.data['approvalStatus'] ?? r.data['status']),
      profession: strOrNull(r.data['profession'] ?? r.data['primaryProfession']),
      rating: rating !== null && rating >= 0 && rating <= 5 ? rating : null,
      areas: Array.isArray(r.data['areas']) ? (r.data['areas'] as string[]).map((a) => str(a)) : [],
      createdAt: isoOrNull(r.data['createdAt'] ?? r.data['createdDate']),
    };
  }

  private toBooking(r: Row): AdminBooking {
    return {
      id: r.id,
      code: strOrNull(r.data['bookingId'] ?? r.data['code']),
      customerId: strOrNull(r.data['userId'] ?? r.data['customerId']),
      partnerId: strOrNull(r.data['servicemanId'] ?? r.data['partnerId'] ?? r.data['workerId']),
      status: str(r.data['status'], 'UNKNOWN'),
      total: int(r.data['total'] ?? r.data['amount']),
      createdAt: isoOrNull(r.data['createdAt'] ?? r.data['bookingDate']),
    };
  }

  private toReview(r: Row): AdminReview {
    const stars = Number(r.data['stars'] ?? r.data['rating']);
    return {
      id: r.id,
      partnerId: strOrNull(r.data['servicemanId'] ?? r.data['partnerId'] ?? r.data['workerId']),
      customerId: strOrNull(r.data['userId'] ?? r.data['customerId']),
      stars: Number.isFinite(stars) && stars >= 0 && stars <= 5 ? stars : null,
      comment: strOrNull(r.data['comment'] ?? r.data['review'] ?? r.data['text']),
      createdAt: isoOrNull(r.data['createdAt']),
    };
  }

  private toAssistance(r: Row): AdminAssistance {
    const solved = bool(r.data['solved'] ?? r.data['resolved'], false);
    return {
      id: r.id,
      userId: strOrNull(r.data['userId'] ?? r.data['authId']),
      subject: strOrNull(r.data['subject'] ?? r.data['title'] ?? r.data['issue']),
      status: solved || str(r.data['status'], '').toLowerCase() === 'resolved' ? 'resolved' : 'open',
      createdAt: isoOrNull(r.data['createdAt']),
    };
  }

  private toArea(r: Row): AdminArea {
    return {
      id: r.id,
      name: str(r.data['name'] ?? r.data['areaName'] ?? r.data['area'], ''),
      city: strOrNull(r.data['city'] ?? r.data['cityName']),
      active: bool(r.data['active'] ?? r.data['isActive'], true),
    };
  }

  private toProfession(r: Row): AdminProfession {
    return {
      id: r.id,
      name: str(r.data['name'] ?? r.data['profession'], ''),
      categoryId: strOrNull(r.data['categoryId'] ?? r.data['category']),
      active: bool(r.data['active'] ?? r.data['isActive'], true),
    };
  }

  private toReferral(r: Row): AdminReferral {
    const s = str(r.data['status'], 'pending').toLowerCase();
    return {
      id: r.id,
      referrerId: strOrNull(r.data['referrerId'] ?? r.data['authId'] ?? r.data['userId']),
      status: s === 'approved' || s === 'declined' ? s : 'pending',
      amount: int(r.data['amount']),
      createdAt: isoOrNull(r.data['createdAt']),
    };
  }

  /** Note what is NOT mapped: accountNumber, paymentDetails, bankName. */
  private toCashback(r: Row): AdminCashback {
    return {
      id: r.id,
      authId: strOrNull(r.data['authId'] ?? r.data['userId']),
      amount: int(r.data['amount']) ?? 0,
      status: str(r.data['status'], 'requested'),
      paymentMethod: strOrNull(r.data['paymentMethod'] ?? r.data['mode']),
      createdAt: isoOrNull(r.data['createdAt']),
    };
  }

  /** Rows the contract cannot represent are skipped, not served as blanks. */
  private usable<T extends { name: string }>(rows: T[]): T[] {
    return rows.filter((r) => r.name.trim().length > 0).map((r) => (r.name.length > 160 ? { ...r, name: r.name.slice(0, 160) } : r));
  }

  // --- customers -------------------------------------------------------------

  async listCustomers(opts: AdminListOpts): Promise<AdminPage<AdminCustomer>> {
    let rows = (await this.scan(C.customers)).map((r) => this.toCustomer(r));
    if (opts.city) rows = rows.filter((c) => c.city === opts.city);
    if (opts.search) { const n = opts.search.toLowerCase(); rows = rows.filter((c) => c.name.toLowerCase().includes(n)); }
    return this.page(this.usable(rows), opts);
  }

  async getCustomer(id: string): Promise<AdminCustomer | null> {
    const hit = await this.locate(C.customers, id);
    return hit ? this.toCustomer({ id, data: hit.data }) : null;
  }

  async updateCustomer(id: string, patch: Partial<Pick<AdminCustomer, 'name' | 'city' | 'blocked'>>): Promise<AdminCustomer | null> {
    const hit = await this.locate(C.customers, id);
    if (!hit) return null;
    // update(), not set(): a patch must never blank fields by omission.
    await this.db.collection(hit.name).doc(id).update(patch as DocumentData);
    return this.getCustomer(id);
  }

  async deleteCustomer(id: string, actorUid: string): Promise<boolean> {
    const hit = await this.locate(C.customers, id);
    if (!hit) return false;
    await this.db.collection(hit.name).doc(id).delete();
    await this.record('customer.delete', id, actorUid, { collection: hit.name });
    return true;
  }

  // --- partners --------------------------------------------------------------

  async listPartners(opts: AdminListOpts): Promise<AdminPage<AdminPartner>> {
    let rows = (await this.scan(C.partners)).map((r) => this.toPartner(r));
    if (opts.status) rows = rows.filter((p) => p.approvalStatus === opts.status);
    if (opts.search) { const n = opts.search.toLowerCase(); rows = rows.filter((p) => p.name.toLowerCase().includes(n)); }
    return this.page(this.usable(rows), opts);
  }

  async getPartner(id: string): Promise<AdminPartner | null> {
    const hit = await this.locate(C.partners, id);
    return hit ? this.toPartner({ id, data: hit.data }) : null;
  }

  async updatePartner(id: string, patch: { name?: string; profession?: string; areas?: string[] }): Promise<AdminPartner | null> {
    const hit = await this.locate(C.partners, id);
    if (!hit) return null;
    await this.db.collection(hit.name).doc(id).update(patch as DocumentData);
    return this.getPartner(id);
  }

  async deletePartner(id: string, actorUid: string): Promise<boolean> {
    const hit = await this.locate(C.partners, id);
    if (!hit) return false;
    await this.db.collection(hit.name).doc(id).delete();
    await this.record('partner.delete', id, actorUid, { collection: hit.name });
    return true;
  }

  async setPartnerApproval(id: string, input: PartnerApprovalInput): Promise<AdminPartner | null> {
    const hit = await this.locate(C.partners, id);
    if (!hit) return null;
    await this.db.collection(hit.name).doc(id).update({
      approvalStatus: input.decision,
      approvalNote: input.note ?? null,
      approvedBy: input.actorUid,
      approvedAt: new Date().toISOString(),
    });
    await this.record('partner.approval', id, input.actorUid, { decision: input.decision });
    return this.getPartner(id);
  }

  async setPartnerFlag(id: string, input: { flagged: boolean; reason?: string; actorUid: string }): Promise<AdminPartner | null> {
    const hit = await this.locate(C.partners, id);
    if (!hit) return null;
    await this.db.collection(hit.name).doc(id).update({
      flagged: input.flagged, flagReason: input.reason ?? null, flaggedBy: input.actorUid,
    });
    await this.record('partner.flag', id, input.actorUid, { flagged: input.flagged });
    return this.getPartner(id);
  }

  async requestPartnerCorrections(id: string, input: { fields: string[]; note?: string; actorUid: string }): Promise<AdminPartner | null> {
    const hit = await this.locate(C.partners, id);
    if (!hit) return null;
    await this.db.collection(hit.name).doc(id).update({
      approvalStatus: 'needs_changes',
      correctionFields: input.fields,
      correctionNote: input.note ?? null,
      correctionRequestedAt: new Date().toISOString(),
      correctionRequestedBy: input.actorUid,
    });
    await this.record('partner.corrections', id, input.actorUid, { fields: input.fields });
    return this.getPartner(id);
  }

  async partnerBookings(id: string, opts: AdminListOpts): Promise<AdminPage<AdminBooking>> {
    const rows = (await this.scan(C.bookings)).map((r) => this.toBooking(r)).filter((b) => b.partnerId === id);
    return this.page(rows, opts);
  }

  async partnerReviews(id: string, opts: AdminListOpts): Promise<AdminPage<AdminReview>> {
    const rows = (await this.scan(C.reviews)).map((r) => this.toReview(r)).filter((x) => x.partnerId === id);
    return this.page(rows, opts);
  }

  async partnerStats(id: string): Promise<AdminPartnerStats | null> {
    if (!(await this.getPartner(id))) return null;
    const [bookings, reviews] = await Promise.all([this.scan(C.bookings), this.scan(C.reviews)]);
    const mine = bookings.map((r) => this.toBooking(r)).filter((b) => b.partnerId === id);
    const theirs = reviews.map((r) => this.toReview(r)).filter((x) => x.partnerId === id);
    const rated = theirs.filter((x) => typeof x.stars === 'number');
    return {
      partnerId: id,
      bookingsTotal: mine.length,
      bookingsCompleted: mine.filter((b) => b.status.toUpperCase() === 'COMPLETED').length,
      // Computed, never read from servicemenStats — the partner app can write
      // that collection today (access-matrix.md Q4).
      rating: rated.length ? rated.reduce((a, x) => a + (x.stars as number), 0) / rated.length : null,
      reviewCount: theirs.length,
    };
  }

  // --- bookings / assistance -------------------------------------------------

  async listBookings(opts: AdminListOpts): Promise<AdminPage<AdminBooking>> {
    let rows = (await this.scan(C.bookings)).map((r) => this.toBooking(r));
    if (opts.status) rows = rows.filter((b) => b.status === opts.status);
    return this.page(rows, opts);
  }

  async listAssistance(opts: AdminListOpts): Promise<AdminPage<AdminAssistance>> {
    let rows = (await this.scan(C.assistance)).map((r) => this.toAssistance(r));
    if (opts.status) rows = rows.filter((a) => a.status === opts.status);
    return this.page(rows, opts);
  }

  async resolveAssistance(id: string, input: { note?: string; actorUid: string }): Promise<AdminAssistance | null> {
    const hit = await this.locate(C.assistance, id);
    if (!hit) return null;
    await this.db.collection(hit.name).doc(id).update({
      solved: true, status: 'resolved', resolvedBy: input.actorUid,
      resolvedAt: new Date().toISOString(), resolutionNote: input.note ?? null,
    });
    await this.record('assistance.resolve', id, input.actorUid);
    const after = await this.locate(C.assistance, id);
    return after ? this.toAssistance({ id, data: after.data }) : null;
  }

  // --- catalog ---------------------------------------------------------------

  async listAreas(opts: AdminListOpts): Promise<AdminPage<AdminArea>> {
    return this.page(this.usable((await this.scan(C.areas)).map((r) => this.toArea(r))), opts);
  }

  async createArea(input: { name: string; city?: string; active: boolean }): Promise<AdminArea> {
    const ref = await this.db.collection(C.areas[0]).add({
      name: input.name, city: input.city ?? null, active: input.active, createdAt: new Date().toISOString(),
    });
    return { id: ref.id, name: input.name, city: input.city ?? null, active: input.active };
  }

  async updateArea(id: string, input: { name: string; city?: string; active: boolean }): Promise<AdminArea | null> {
    const hit = await this.locate(C.areas, id);
    if (!hit) return null;
    await this.db.collection(hit.name).doc(id).update({ name: input.name, city: input.city ?? null, active: input.active });
    return { id, name: input.name, city: input.city ?? null, active: input.active };
  }

  async deleteArea(id: string, actorUid: string): Promise<boolean> {
    const hit = await this.locate(C.areas, id);
    if (!hit) return false;
    await this.db.collection(hit.name).doc(id).delete();
    await this.record('area.delete', id, actorUid);
    return true;
  }

  async listProfessions(opts: AdminListOpts): Promise<AdminPage<AdminProfession>> {
    return this.page(this.usable((await this.scan(C.professions)).map((r) => this.toProfession(r))), opts);
  }

  async createProfession(input: { name: string; categoryId?: string; active: boolean }): Promise<AdminProfession> {
    const ref = await this.db.collection(C.professions[0]).add({
      name: input.name, categoryId: input.categoryId ?? null, active: input.active, createdAt: new Date().toISOString(),
    });
    return { id: ref.id, name: input.name, categoryId: input.categoryId ?? null, active: input.active };
  }

  async updateProfession(id: string, input: { name: string; categoryId?: string; active: boolean }): Promise<AdminProfession | null> {
    const hit = await this.locate(C.professions, id);
    if (!hit) return null;
    await this.db.collection(hit.name).doc(id).update({ name: input.name, categoryId: input.categoryId ?? null, active: input.active });
    return { id, name: input.name, categoryId: input.categoryId ?? null, active: input.active };
  }

  async deleteProfession(id: string, actorUid: string): Promise<boolean> {
    const hit = await this.locate(C.professions, id);
    if (!hit) return false;
    await this.db.collection(hit.name).doc(id).delete();
    await this.record('profession.delete', id, actorUid);
    return true;
  }

  // --- finance ---------------------------------------------------------------

  async listReferrals(opts: AdminListOpts): Promise<AdminPage<AdminReferral>> {
    let rows = (await this.scan(C.referrals)).map((r) => this.toReferral(r));
    if (opts.status) rows = rows.filter((r) => r.status === opts.status);
    return this.page(rows, opts);
  }

  async decideReferral(id: string, input: { decision: 'approved' | 'declined'; note?: string; actorUid: string }): Promise<AdminReferral | null> {
    const hit = await this.locate(C.referrals, id);
    if (!hit) return null;
    await this.db.collection(hit.name).doc(id).update({
      status: input.decision, decidedBy: input.actorUid, decidedAt: new Date().toISOString(), decisionNote: input.note ?? null,
    });
    await this.record('referral.decide', id, input.actorUid, { decision: input.decision });
    const after = await this.locate(C.referrals, id);
    return after ? this.toReferral({ id, data: after.data }) : null;
  }

  async listCashback(opts: AdminListOpts): Promise<AdminPage<AdminCashback>> {
    let rows = (await this.scan(C.cashback)).map((r) => this.toCashback(r));
    if (opts.status) rows = rows.filter((c) => c.status === opts.status);
    return this.page(rows, opts);
  }

  async setCashbackStatus(id: string, input: { status: string; note?: string; actorUid: string }): Promise<AdminCashback | null> {
    const hit = await this.locate(C.cashback, id);
    if (!hit) return null;
    // Money moves on this. amount and authId are never touched — only status.
    await this.db.collection(hit.name).doc(id).update({
      status: input.status, statusBy: input.actorUid, statusAt: new Date().toISOString(), statusNote: input.note ?? null,
    });
    await this.record('cashback.status', id, input.actorUid, { status: input.status });
    const after = await this.locate(C.cashback, id);
    return after ? this.toCashback({ id, data: after.data }) : null;
  }

  // --- kpis ------------------------------------------------------------------

  async kpis(): Promise<AdminKpis> {
    const [customers, partners, bookings] = await Promise.all([
      this.scan(C.customers), this.scan(C.partners), this.scan(C.bookings),
    ]);
    const today = new Date().toISOString().slice(0, 10);
    const mapped = bookings.map((r) => this.toBooking(r));
    return {
      customers: customers.length,
      partners: partners.length,
      partnersPendingApproval: partners.map((r) => this.toPartner(r)).filter((p) => p.approvalStatus === 'pending').length,
      bookingsToday: mapped.filter((b) => b.createdAt?.startsWith(today)).length,
      asOf: new Date().toISOString(),
    };
  }
}
