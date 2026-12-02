import 'server-only';
import { and, asc, desc, eq, gte, inArray, isNull, ne, sql } from 'drizzle-orm';
import { db } from '@/db';
import { boats, customers, leadActivities, leads, settings, users, type Lead, type User } from '@/db/schema';
import { audit } from './audit';
import { randomDigits } from './crypto';
import { leadCard, lineEnabled, pushLine, text } from './line';
import { loadLineCfg } from './line-config';
import { loadLeadNotify } from './line-notify';
import { marketingConfig } from './marketing';
import { sendMetaEvent } from './meta';
import { can } from './perms';
import { SCORE_LABEL, SOURCE_LABEL, STATUS_LABEL, scoreLead, type LeadStatus } from './lead-meta';
import { surchargeWarning } from './surcharge';

export * from './lead-meta';

export const appUrl = () => (process.env.APP_URL || 'http://localhost:3009').replace(/\/$/, '');
export const normPhone = (p: string) => { let d = p.replace(/\D/g, ''); if (d.startsWith('0') && d.length === 10) d = '66' + d.slice(1); return d; };
/** the key a web customer is merged on: the phone digits, or for a LINE ID / email (few or no digits) the ID itself.
 *  Before this, every LINE-ID-only customer got the same empty key and was merged into one customer. */
export const contactKey = (p: string) => { const d = normPhone(p); return d.length >= 6 ? d : 'id:' + p.trim().toLowerCase().replace(/\s+/g, ''); };
const ymd = (d = new Date()) => d.toISOString().slice(2, 10).replace(/-/g, '');

export type LeadInput = {
  name: string; phone: string; email?: string | null; whatsapp?: string | null; item?: string | null; program?: string | null; date?: string | null; adults?: number; children?: number; slot?: string | null; message?: string | null;
  marketingConsent?: boolean; lang?: string; contactVia?: string;
  ctx?: { source?: string; medium?: string; campaign?: string; content?: string; gclid?: string; fbclid?: string; referrer?: string; landing_page?: string; first_touch?: unknown; pages_viewed?: number; visits?: number; returning?: boolean; boats_viewed?: string[]; device?: string; event_id?: string; current_page?: string };
  ip?: string | null; userAgent?: string | null;
};

/** Pick the next sales person: active, receives leads, speaks the customer's language when possible. */
async function nextAssignee(lang: string, tx: typeof db) {
  const pool = await tx.select().from(users).where(and(eq(users.active, true), eq(users.receivesLeads, true), ne(users.role, 'BOT'))).orderBy(asc(users.createdAt));
  if (!pool.length) return null;
  const langMatch = pool.filter(u => u.languages.includes(lang));
  const candidates = langMatch.length ? langMatch : pool;
  const [st] = await tx.select().from(settings).where(eq(settings.key, 'rr.last'));
  const last = (st?.value as string) ?? '';
  const i = candidates.findIndex(u => u.id === last);
  const pick = candidates[(i + 1) % candidates.length];
  await tx.insert(settings).values({ key: 'rr.last', value: pick.id }).onConflictDoUpdate({ target: settings.key, set: { value: pick.id } });
  return pick;
}

/** Create (or merge) a lead from the website / chat / manual entry, assign it and notify sales. */
export async function createLead(input: LeadInput, actor?: User) {
  const phoneNorm = contactKey(input.phone);
  const c = input.ctx ?? {};
  const boatSlug = input.item?.startsWith('boat:') ? input.item.slice(5) : null;
  const lang = input.lang === 'en' ? 'en' : 'th';

  const result = await db.transaction(async t => {
    const tx = t as unknown as typeof db;
    await tx.execute(sql`select pg_advisory_xact_lock(777001)`);
    // customer: merge by phone
    let [cust] = await tx.select().from(customers).where(eq(customers.phoneNorm, phoneNorm));
    // a customer in the admin trash who sends a new request comes back (with their earlier leads)
    if (cust?.trash) [cust] = await tx.update(customers).set({ trash: null, updatedAt: new Date() }).where(eq(customers.id, cust.id)).returning();
    const consent = !!input.marketingConsent;
    if (!cust) {
      [cust] = await tx.insert(customers).values({ name: input.name.trim(), phone: input.phone.trim(), phoneNorm, email: input.email || null, whatsapp: input.whatsapp || null, lang, marketingConsent: consent, consentAt: consent ? new Date() : null, consentSource: consent ? 'web_form' : null }).returning();
    } else {
      [cust] = await tx.update(customers).set({ email: cust.email || input.email || null, whatsapp: input.whatsapp || cust.whatsapp || null, ...(consent && !cust.marketingConsent ? { marketingConsent: true, consentAt: new Date(), consentSource: 'web_form' } : {}), updatedAt: new Date() }).where(eq(customers.id, cust.id)).returning();
    }
    // duplicate within 24h for the same item → add to the existing lead instead of a new one
    const [dupe] = await tx.select().from(leads).where(and(eq(leads.customerId, cust.id), isNull(leads.trash), gte(leads.createdAt, new Date(Date.now() - 864e5)), inArray(leads.status, ['NEW', 'CONTACTED', 'TALKING']))).orderBy(desc(leads.createdAt)).limit(1);
    if (dupe && (dupe.item ?? '') === (input.item ?? '')) {
      await tx.insert(leadActivities).values({ leadId: dupe.id, type: 'resubmit', data: { message: input.message, date: input.date, adults: input.adults } });
      return { lead: dupe, customer: cust, duplicate: true, assignee: dupe.assignedToId ? (await tx.select().from(users).where(eq(users.id, dupe.assignedToId)))[0] ?? null : null };
    }
    const wonBefore = (await tx.select({ n: sql<number>`count(*)::int` }).from(leads).where(and(eq(leads.customerId, cust.id), eq(leads.status, 'WON'))))[0].n > 0;
    const sc = scoreLead({ tripDate: input.date ?? null, adults: input.adults ?? 2, children: input.children ?? 0, pagesViewed: c.pages_viewed ?? null, boatsViewed: c.boats_viewed ?? [], program: input.program ?? null, returning: !!c.returning, source: c.source ?? 'direct', hasEmail: !!input.email, wonBefore });
    const assignee = actor && actor.role === 'SALES' ? actor : await nextAssignee(lang, tx);
    let ref = `LD-${ymd()}-${randomDigits(4)}`;
    while ((await tx.select({ id: leads.id }).from(leads).where(eq(leads.ref, ref))).length) ref = `LD-${ymd()}-${randomDigits(4)}`;
    const [lead] = await tx.insert(leads).values({
      ref, customerId: cust.id, item: input.item || null, boatSlug, program: input.program || null, tripDate: input.date || null, adults: input.adults ?? 2, children: input.children ?? 0, slot: input.slot || null, message: input.message || null,
      source: c.source || 'direct', medium: c.medium || null, campaign: c.campaign || null, content: c.content || null, gclid: c.gclid || null, fbclid: c.fbclid || null, referrer: c.referrer || null, landingPage: c.landing_page || null,
      firstTouch: c.first_touch ?? null, pagesViewed: c.pages_viewed ?? null, visits: c.visits ?? null, boatsViewed: (c.boats_viewed ?? []).slice(0, 10), device: c.device || null, lang, contactVia: input.contactVia || 'web_form', eventId: c.event_id || null,
      ip: input.ip ?? null, userAgent: input.userAgent ?? null, score: sc.score, scoreReasons: sc.reasons, assignedToId: assignee?.id ?? null,
      status: actor ? 'CONTACTED' : 'NEW', firstReplyAt: actor ? new Date() : null,
    }).returning();
    await tx.insert(leadActivities).values({ leadId: lead.id, userId: actor?.id ?? null, type: 'created', data: { via: lead.contactVia, source: lead.source, assignedTo: assignee?.name ?? null } });
    await audit(actor ? { id: actor.id, role: actor.role } : null, { action: 'create', entity: 'lead', ref: lead.ref, label: `${lead.ref} · ${cust.name}`, changes: [{ f: 'แหล่งที่มา', from: null, to: SOURCE_LABEL[lead.source] ?? lead.source }, { f: 'มอบหมาย', from: null, to: assignee?.name ?? 'ยังไม่มี' }], ip: input.ip, userAgent: input.userAgent }, tx);
    return { lead, customer: cust, duplicate: false, assignee };
  });

  // side effects outside the transaction
  void notifyNewLead(result.lead, result.customer, result.assignee, result.duplicate).catch(e => console.error('[notify]', e));
  if (!result.duplicate && !actor) void import('./lead-mail').then(m => m.sendLeadAck(result.lead.id)).catch(e => console.error('[ack mail]', e));   // "we got your request" email (ตั้งค่า › อีเมล & เอกสาร)
  if (!result.duplicate && !actor && (await marketingConfig()).conv.lead) void sendMetaEvent({ name: 'Lead', leadId: result.lead.id, eventId: c.event_id, email: input.email, phone: input.phone, fbclid: c.fbclid, ip: input.ip, userAgent: input.userAgent, url: c.current_page ? appUrl() + c.current_page : undefined, custom: { content_name: input.item ?? undefined, lead_source: c.source } });
  return result;
}

async function boatInfo(slug: string | null) {
  if (!slug) return null;
  const [b] = await db.select({ name: boats.name, images: boats.images }).from(boats).where(eq(boats.slug, slug));
  // the card photo: the boat's hero picture, else its first one
  return { name: b?.name ?? slug, img: b?.images.find(u => u.endsWith('-hero.webp')) ?? b?.images[0] ?? null };
}

export async function leadCardFor(l: Lead, cust: { name: string; phone: string; whatsapp?: string | null }, title?: string) {
  const bi = await boatInfo(l.boatSlug);
  const boat = bi?.name ?? (l.item?.split(':')[1] ?? 'ยังไม่ระบุ');
  const sur = await surchargeWarning(l.boatSlug, l.tripDate);   // holiday surcharge: sales confirm the price with the owner
  const date = (l.tripDate ? new Date(l.tripDate + 'T00:00:00').toLocaleDateString('th-TH', { day: 'numeric', month: 'short', year: '2-digit' }) : '-') + (sur ? ` · ⚠️ ${sur}` : '');
  const first = cust.name.split(' ')[0];
  const waText = l.lang === 'en' ? `Hi ${first}, this is Boat Trip Thailand. Thanks for your request for ${boat}${l.tripDate ? ' on ' + l.tripDate : ''}. Let me check availability for you.` : `สวัสดีค่ะคุณ${first} จาก Boat Trip Thailand ได้รับคำขอเรื่อง ${boat}${l.tripDate ? ' วันที่ ' + date : ''} แล้วนะคะ ขอเช็กคิวเรือให้สักครู่ค่ะ`;
  return leadCard({ id: l.id, ref: l.ref, name: cust.name, phone: cust.phone, whatsapp: cust.whatsapp, boat, program: l.program, img: bi?.img ?? null, date, guests: `${l.adults} ผู้ใหญ่${l.children ? ` + ${l.children} เด็ก` : ''}`, source: (SOURCE_LABEL[l.source] ?? l.source) + (l.campaign ? ` · ${l.campaign}` : ''), score: l.score, scoreLabel: SCORE_LABEL(l.score).th, message: l.message, lang: l.lang, at: l.createdAt }, { title, appUrl: appUrl(), waText });
}

export async function lineGroupId() {
  if (process.env.LINE_GROUP_ID) return process.env.LINE_GROUP_ID;
  const [s] = await db.select().from(settings).where(eq(settings.key, 'line.groupId'));
  return (s?.value as string) || null;
}

async function notifyNewLead(l: Lead, cust: { name: string; phone: string; whatsapp?: string | null }, assignee: User | null, duplicate: boolean) {
  // the LINE keys saved in the admin are read from the database; right after a start/deploy they are not cached yet,
  // and the synchronous lineEnabled() then said "off" and the first lead's alert was silently skipped
  await loadLineCfg();
  if (!lineEnabled()) {
    console.warn('[notify] LINE is not set up (or its saved keys cannot be decrypted): no alert for lead', l.ref);
    await db.insert(leadActivities).values({ leadId: l.id, type: 'line', data: { ok: false, error: 'ยังไม่ได้เชื่อม LINE (หรือกุญแจที่บันทึกไว้ถอดรหัสไม่ได้)' } });
    return;
  }
  const N = await loadLeadNotify();
  if (duplicate ? !N.dupLead : !N.newLead) return;
  const card = await leadCardFor(l, cust, duplicate ? 'ลูกค้าส่งคำขอซ้ำ' : assignee ? `ลีดใหม่ของ ${assignee.name} · ตอบภายใน ${N.slaMinutes} นาที` : 'ลีดใหม่ · ยังไม่มีผู้รับ');
  await deliverLine(l.id, card, assignee, N.personal, null);
}

/** sends a lead card to the sales group (every lead), and to the assignee's own chat only when "personal" is on or
 *  no group is connected; records the result on the lead (type 'line') */
async function deliverLine(leadId: string, card: Parameters<typeof pushLine>[1][number], assignee: User | null, personal: boolean, by: User | null) {
  const group = await lineGroupId(), sent: string[] = [], errs: string[] = [];
  if (group) { const r = await pushLine(group, [card]); if (r.ok) sent.push('กลุ่มทีมขาย'); else errs.push(`กลุ่มทีมขาย: ${r.error}`); }
  if (assignee?.lineUserId && (personal || !group)) { const r = await pushLine(assignee.lineUserId, [card]); if (r.ok) sent.push(assignee.name); else errs.push(`${assignee.name}: ${r.error}`); }
  if (!sent.length && !errs.length) errs.push('ไม่มีผู้รับ: ยังไม่ได้เชื่อมกลุ่ม LINE ทีมขาย และผู้รับผิดชอบยังไม่ได้เชื่อม LINE');
  const res = { ok: sent.length > 0, to: sent.join(', '), error: errs.join(' · ') };
  await db.insert(leadActivities).values({ leadId, userId: by?.id ?? null, type: 'line', data: { ...res, manual: !!by } });
  return res;
}

/** /admin → ลีด → "ส่งแจ้งเตือน LINE": the same card again, to the sales group (+ the assignee when "personal" is on), sent by a person */
export async function sendLeadLine(l: Lead, by: User) {
  await loadLineCfg();
  if (!lineEnabled()) throw new Error('ยังไม่ได้เชื่อม LINE · ตั้งค่าที่ ตั้งค่า → LINE & แจ้งเตือน');
  const [cust] = await db.select().from(customers).where(eq(customers.id, l.customerId));
  const [assignee] = l.assignedToId ? await db.select().from(users).where(eq(users.id, l.assignedToId)) : [];
  const card = await leadCardFor(l, { name: cust?.name ?? '-', phone: cust?.phone ?? '', whatsapp: cust?.whatsapp }, assignee ? `ลีดของ ${assignee.name} · ส่งโดย ${by.name}` : `ลีด · ส่งโดย ${by.name}`);
  return deliverLine(l.id, card, assignee ?? null, (await loadLeadNotify()).personal, by);
}

/** Leads not contacted within SLA → alert the group (and admins) once. Called every minute by instrumentation. */
export async function checkSla() {
  const N = await loadLeadNotify();
  if (!N.sla) return 0;   // switched off: nothing is marked, so leads still waiting are checked again once it is back on
  const mins = N.slaMinutes;
  const late = await db.query.leads.findMany({ where: and(eq(leads.status, 'NEW'), isNull(leads.trash), sql`${leads.createdAt} < now() - (${mins} || ' minutes')::interval`, sql`not exists (select 1 from lead_activities a where a.lead_id = ${leads.id} and a.type = 'sla_alert')`), with: { customer: true, assignedTo: true }, limit: 20 });
  if (!late.length) return 0;
  const group = await lineGroupId();
  const admins = await db.select().from(users).where(and(eq(users.active, true), inArray(users.role, ['SUPER_ADMIN', 'ADMIN'])));
  for (const l of late) {
    await db.insert(leadActivities).values({ leadId: l.id, type: 'sla_alert', data: { minutes: mins } });
    if (!lineEnabled()) continue;
    const msg = text(`⏰ ลีด ${l.ref} (${l.customer.name}) รอเกิน ${mins} นาทีแล้ว${l.assignedTo ? ` · ผู้รับ: ${l.assignedTo.name}` : ''}\nใครว่างกด "รับเรื่อง" ได้เลย`);
    const card = await leadCardFor(l, l.customer, `เลยเวลาตอบ ${mins} นาที`);
    if (group) await pushLine(group, [msg, card]);
    else for (const a of admins) if (a.lineUserId) await pushLine(a.lineUserId, [msg, card]);
  }
  return late.length;
}

/** Status change with validation, activity, audit and ad-platform feedback */
export async function setLeadStatus(lead: Lead, status: LeadStatus, actor: User, extra: { lostReason?: string } = {}) {
  if (lead.status === status) return lead;
  if (status === 'LOST' && !extra.lostReason && !lead.lostReason) throw new Error('ต้องระบุเหตุผลที่ไม่สำเร็จ');
  const patch: Partial<Lead> = { status, updatedAt: new Date() };
  if (lead.status === 'NEW' && !lead.firstReplyAt) patch.firstReplyAt = new Date();
  if (status === 'WON') patch.wonAt = new Date();
  if (status === 'LOST') patch.lostReason = extra.lostReason ?? lead.lostReason;
  if (status === 'WON' || status === 'LOST') patch.nextFollowUp = null;
  const [u] = await db.update(leads).set(patch).where(eq(leads.id, lead.id)).returning();
  await db.insert(leadActivities).values({ leadId: lead.id, userId: actor.id, type: 'status', data: { from: lead.status, to: status, lostReason: patch.lostReason ?? null } });
  await audit({ id: actor.id, role: actor.role }, { action: 'status', entity: 'lead', ref: lead.ref, label: lead.ref, changes: [{ f: 'สถานะ', from: STATUS_LABEL[lead.status], to: STATUS_LABEL[status] }, ...(status === 'LOST' ? [{ f: 'เหตุผล', from: null, to: patch.lostReason }] : [])] });
  if ((status === 'TALKING' || status === 'WON') && (await marketingConfig()).conv[status === 'WON' ? 'won' : 'qualified']) {
    const [cust] = await db.select().from(customers).where(eq(customers.id, lead.customerId));
    void sendMetaEvent({ name: status === 'WON' ? 'Converted' : 'QualifiedLead', leadId: lead.id, eventId: `${lead.id}.${status}`, email: cust?.email, phone: cust?.phone, fbclid: lead.fbclid, actionSource: 'system_generated', custom: { lead_event_source: 'Boat Trip Admin', event_source: 'crm' } });
  }
  return u;
}

/** Row-level access: sales only see leads assigned to them */
export const canSeeLead = (u: User, l: Pick<Lead, 'assignedToId'>) => can(u, 'leads_all') || l.assignedToId === u.id;
