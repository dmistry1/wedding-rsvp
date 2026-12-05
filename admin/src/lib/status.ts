import type { EventRow, GuestRow, GuestStatus, PartyRow } from './types';

// Same definitions as admin_dashboard(): only active events count.
const activeInvites = (g: GuestRow, active: Set<string>) => g.invitations.filter((i) => active.has(i.event_id));

function statusOf(inv: { status: unknown }[]): GuestStatus {
  if (!inv.length) return 'not_invited';
  const answered = inv.filter((i) => i.status).length;
  return answered === 0 ? 'pending' : answered < inv.length ? 'partial' : 'responded';
}

export const guestStatus = (g: GuestRow, active: Set<string>) => statusOf(activeInvites(g, active));
export const partyStatus = (p: PartyRow, active: Set<string>) =>
  statusOf(p.guests.flatMap((g) => activeInvites(g, active)));

export const isAttending = (g: GuestRow, active: Set<string>) =>
  activeInvites(g, active).some((i) => i.status === 'attending');

export function guestName(g: GuestRow, party?: PartyRow): string {
  const n = `${g.first_name ?? ''} ${g.last_name ?? ''}`.trim();
  if (n) return n;
  const host = party?.guests.find((x) => x.id === g.plus_one_of);
  return host?.first_name ? `Guest of ${host.first_name}` : 'Unnamed guest';
}

export const activeEventIds = (events: EventRow[]) => new Set(events.filter((e) => e.is_active).map((e) => e.id));

export const STATUS_LABEL: Record<GuestStatus, string> = {
  responded: 'Responded',
  partial: 'Partial',
  pending: 'Pending',
  not_invited: 'Not invited',
};
