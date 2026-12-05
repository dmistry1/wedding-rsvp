// Glue between admin data (admin_guest_list) and the shared email renderer
// used by the edge function, so previews match what guests receive.
import {
  rsvpLink, type ConfirmationSettings, type MergeContext, type PartyForEmail,
} from '../../../supabase/functions/_shared/email.ts';
import { activeEventIds, guestName, partyStatus } from './status';
import type { GuestList, PartyRow, Settings } from './types';

export * from '../../../supabase/functions/_shared/email.ts';

/** Same rule as private.party_recipient(): party override, else first named guest's email. */
export function partyRecipient(p: PartyRow): string | null {
  const override = p.confirmation_email?.trim();
  if (override) return override.toLowerCase();
  const g = [...p.guests].sort((a, b) => a.sort_order - b.sort_order).find((x) => !x.is_plus_one && x.email?.trim());
  return g?.email?.trim().toLowerCase() ?? null;
}

export function mergeContext(p: PartyRow, list: GuestList, s: Settings): MergeContext {
  const active = activeEventIds(list.events);
  const events = list.events.filter((e) => e.is_active).sort((a, b) => a.starts_at.localeCompare(b.starts_at));
  return {
    party_label: p.label,
    first_names: p.guests.filter((g) => !g.is_plus_one && g.first_name).map((g) => g.first_name!),
    status: p.guests
      .map((g) => ({
        name: guestName(g, p),
        events: events
          .map((e) => ({ e, inv: g.invitations.find((i) => i.event_id === e.id && active.has(i.event_id)) }))
          .filter((x) => x.inv)
          .map((x) => ({ name: x.e.name, status: x.inv!.status })),
      }))
      .filter((l) => l.events.length),
    rsvp_url: rsvpLink(s.rsvp_page_url, p.id),
    deadline: s.rsvp_deadline,
    couple_names: s.couple_names,
    timezone: s.timezone,
  };
}

/** Shape the confirmation renderer expects (what rsvp_get_party returns). */
export function partyForEmail(p: PartyRow, list: GuestList): PartyForEmail {
  const active = list.events.filter((e) => e.is_active);
  const guests = [...p.guests].sort((a, b) => a.sort_order - b.sort_order);
  return {
    party: { id: p.id, label: p.label },
    guests,
    events: active
      .map((e) => ({ ...e, guest_ids: guests.filter((g) => g.invitations.some((i) => i.event_id === e.id)).map((g) => g.id) }))
      .filter((e) => e.guest_ids.length),
    responses: guests.flatMap((g) =>
      g.invitations.filter((i) => i.status).map((i) => ({ guest_id: g.id, event_id: i.event_id, status: i.status! }))),
    questions: list.questions.filter((q) => q.is_active),
    answers: p.answers,
  };
}

export const confirmationSettings = (s: Settings): ConfirmationSettings => s;

// ---- audience -----------------------------------------------------------------------

export type AudienceStatus = 'all' | 'not_complete' | 'pending' | 'responded' | 'attending' | 'declined_all';
export interface Audience { status: AudienceStatus; event: string; side: string; tag: string }
export const ALL_AUDIENCE: Audience = { status: 'all', event: '', side: '', tag: '' };

export const AUDIENCE_LABEL: Record<AudienceStatus, string> = {
  all: 'Everyone',
  not_complete: 'Haven’t finished their RSVP',
  pending: 'Haven’t started their RSVP',
  responded: 'Fully responded',
  attending: 'Attending something',
  declined_all: 'Declined everything',
};

export function matchesAudience(p: PartyRow, list: GuestList, a: Audience): boolean {
  const active = activeEventIds(list.events);
  const st = partyStatus(p, active);
  if (st === 'not_invited') return false;
  const invs = p.guests.flatMap((g) => g.invitations.filter((i) => active.has(i.event_id)));
  const attending = invs.some((i) => i.status === 'attending');
  const ok = {
    all: true,
    not_complete: st !== 'responded',
    pending: st === 'pending',
    responded: st === 'responded',
    attending,
    declined_all: st === 'responded' && !attending,
  }[a.status];
  if (!ok) return false;
  if (a.event && !invs.some((i) => i.event_id === a.event)) return false;
  if (a.side && p.side !== a.side) return false;
  if (a.tag && !p.tags.includes(a.tag)) return false;
  return true;
}
