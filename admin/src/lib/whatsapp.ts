// Free WhatsApp messaging: wa.me links open WhatsApp on your phone with the
// message typed in; you tap send. Nothing is sent by this site.
import type { PartyRow } from './types';

/** A family's personal RSVP link: the RSVP page with #rsvp=<family id>. */
export function rsvpLink(pageUrl: string | null, partyId: string): string {
  return pageUrl ? `${pageUrl.replace(/#.*$/, '')}#rsvp=${partyId}` : '';
}

export interface WaSettings { couple_names: string; rsvp_page_url: string | null; whatsapp_message: string }

/** Digits for wa.me (country code included). Numbers typed without a
 *  country code are assumed to be US/Canada when they have 10 digits. */
export function waNumber(phone: string | null | undefined): string | null {
  if (!phone?.trim()) return null;
  const raw = phone.trim();
  let d = raw.replace(/\D/g, '');
  if (raw.startsWith('00')) d = d.slice(2);
  else if (!raw.startsWith('+') && d.length === 10) d = '1' + d;
  return d.length >= 8 && d.length <= 15 ? d : null;
}

const joinNames = (ns: string[]) => ns.length <= 1 ? ns.join('') : `${ns.slice(0, -1).join(', ')} & ${ns[ns.length - 1]}`;

/** The family's WhatsApp number: first guest (by order) with a usable phone. */
export function familyPhone(p: PartyRow): string | null {
  for (const g of [...p.guests].sort((a, b) => a.sort_order - b.sort_order)) {
    if (g.is_plus_one) continue;
    const n = waNumber(g.phone);
    if (n) return n;
  }
  return null;
}

export function waMessage(p: PartyRow, s: WaSettings): string {
  const firsts = p.guests.filter((g) => !g.is_plus_one && g.first_name).map((g) => g.first_name!);
  const values: Record<string, string> = {
    first_names: joinNames(firstNames(firsts, p)),
    family: p.label,
    couple_names: s.couple_names,
    rsvp_link: rsvpLink(s.rsvp_page_url, p.id),
  };
  return s.whatsapp_message.replace(/\{\{\s*(\w+)\s*\}\}/g, (m, k: string) => values[k] ?? m);
}
// 3+ people: greet the family ("Mistry Family") rather than listing everyone.
const firstNames = (firsts: string[], p: PartyRow) => (firsts.length > 2 ? [p.label] : firsts);

export function waLink(p: PartyRow, s: WaSettings): string | null {
  const n = familyPhone(p);
  return n ? `https://wa.me/${n}?text=${encodeURIComponent(waMessage(p, s))}` : null;
}

/** A .vcf with everyone who has a phone, to import into your phone's
 *  contacts. WhatsApp broadcast lists only reach people saved in contacts. */
export function contactsVcf(parties: PartyRow[]): { vcf: string; count: number } {
  const esc = (v: string) => v.replace(/[\\,;]/g, (c) => '\\' + c).replace(/\n/g, '\\n');
  const cards: string[] = [];
  for (const p of parties) {
    for (const g of p.guests) {
      const n = waNumber(g.phone);
      if (!n || g.is_plus_one) continue;
      const first = g.first_name ?? '', last = g.last_name ?? '';
      cards.push(['BEGIN:VCARD', 'VERSION:3.0', `N:${esc(last)};${esc(first)};;;`, `FN:${esc(`${first} ${last}`.trim())}`,
        `TEL;TYPE=CELL:+${n}`, `NOTE:${esc(`Wedding guest · ${p.label}`)}`, 'END:VCARD'].join('\r\n'));
    }
  }
  return { vcf: cards.join('\r\n') + (cards.length ? '\r\n' : ''), count: cards.length };
}
