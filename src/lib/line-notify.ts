import 'server-only';
import { eq } from 'drizzle-orm';
import { db } from '@/db';
import { settings } from '@/db/schema';

/** ตั้งค่า → LINE & แจ้งเตือน → "การแจ้งเตือนที่ส่ง": on/off for the lead messages. .env values are the defaults. */
/** personal: also send each lead card to the assignee's own LINE chat (off = the sales group only; with no group
 *  connected the card still goes to the assignee, or nobody would see it). alwaysGroup: old setting, no longer read. */
export type LeadNotify = { newLead: boolean; dupLead: boolean; sla: boolean; slaMinutes: number; personal: boolean; alwaysGroup?: boolean; at?: string; by?: string };
const KEY = 'line.notify';
const envMins = () => { const n = Math.round(Number(process.env.LEAD_SLA_MINUTES || 15)); return n >= 1 && n <= 1440 ? n : 15; };
const defaults = (): LeadNotify => ({ newLead: true, dupLead: true, sla: true, slaMinutes: envMins(), personal: false });

export async function loadLeadNotify(): Promise<LeadNotify> {
  const [r] = await db.select().from(settings).where(eq(settings.key, KEY));
  return { ...defaults(), ...((r?.value as Partial<LeadNotify>) ?? {}) };
}

export async function saveLeadNotify(b: Record<string, unknown>, by: string) {
  const before = await loadLeadNotify();
  const bool = (k: 'newLead' | 'dupLead' | 'sla' | 'personal') => b[k] === undefined ? before[k] : b[k] === true;
  const m = Math.round(Number(b.slaMinutes));
  const after: LeadNotify = { newLead: bool('newLead'), dupLead: bool('dupLead'), sla: bool('sla'), personal: bool('personal'),
    slaMinutes: b.slaMinutes === undefined ? before.slaMinutes : m >= 5 && m <= 240 ? m : before.slaMinutes, at: new Date().toISOString(), by };
  await db.insert(settings).values({ key: KEY, value: after }).onConflictDoUpdate({ target: settings.key, set: { value: after } });
  return { before, after };
}
