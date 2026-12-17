// Pure RSVP rules (no DOM). These MIRROR the server rules in
// private.answer_applies / rsvp_submit so the form shows exactly the
// questions the server will accept. The server remains the authority.
import type { AnswerValue, Guest, PartyData, Question, RsvpEvent, ShowIf, Status } from './types';

export interface FormState {
  data: PartyData;
  statuses: Map<string, Status>;                          // `${guestId}|${eventId}`
  answers: Map<string, AnswerValue>;                      // answerKey()
  names: Map<string, { first: string; last: string }>;    // plus-one names
  bringing: Map<string, boolean>;                         // plus-one id -> "bringing a guest?" (unset = not answered)
  email: string;
  phone: string;                                          // as typed (national or +international)
  country: string;                                        // dialling code, e.g. '+1', or '' = typed with +
}

export const respKey = (guestId: string, eventId: string) => `${guestId}|${eventId}`;
export const answerKey = (qid: string, guestId: string | null, eventId: string | null) =>
  `${qid}|${guestId ?? ''}|${eventId ?? ''}`;

export function initState(data: PartyData): FormState {
  const statuses = new Map<string, Status>();
  for (const r of data.responses) statuses.set(respKey(r.guest_id, r.event_id), r.status);
  const answers = new Map<string, AnswerValue>();
  for (const a of data.answers) answers.set(answerKey(a.question_id, a.guest_id, a.event_id), a.value);
  const names = new Map<string, { first: string; last: string }>();
  const bringing = new Map<string, boolean>();
  for (const g of data.guests) {
    if (!g.is_plus_one) continue;
    names.set(g.id, { first: g.first_name ?? '', last: g.last_name ?? '' });
    // Already answered before? Bringing = attending anything (or named).
    const mine = data.responses.filter((r) => r.guest_id === g.id);
    if (mine.length) bringing.set(g.id, mine.some((r) => r.status === 'attending') || !!g.first_name);
  }
  return { data, statuses, answers, names, bringing, email: '', phone: '', country: '+1' };
}

// ---- Plus-ones ("Bringing a guest?") ------------------------------------------

export const plusOnes = (s: FormState) => s.data.guests.filter((g) => g.is_plus_one);
const isPlusOne = (s: FormState, gid: string) => !!guestById(s, gid)?.is_plus_one;

/** Guests shown on an event card: a plus-one only once they're coming. */
export const visibleGuestIds = (s: FormState, guestIds: string[]) =>
  guestIds.filter((gid) => !isPlusOne(s, gid) || s.bringing.get(gid) === true);

/** Yes/No to bringing a guest. "No" declines the plus-one everywhere. */
export function setBringing(s: FormState, gid: string, yes: boolean) {
  const was = s.bringing.get(gid);
  s.bringing.set(gid, yes);
  for (const e of s.data.events) {
    if (!e.guest_ids.includes(gid)) continue;
    if (!yes) s.statuses.set(respKey(gid, e.id), 'declined');
    else if (was === false) s.statuses.delete(respKey(gid, e.id));   // let them choose again
  }
}

// ---- Names ---------------------------------------------------------------

export function guestName(s: FormState, g: Guest): string {
  if (g.is_plus_one) {
    const n = s.names.get(g.id);
    const full = n ? `${n.first} ${n.last}`.trim() : '';
    if (full) return full;
    const host = s.data.guests.find((x) => x.id === g.plus_one_of);
    return host?.first_name ? `Guest of ${host.first_name}` : 'Your guest';
  }
  return `${g.first_name ?? ''} ${g.last_name ?? ''}`.trim();
}

export const guestById = (s: FormState, id: string) => s.data.guests.find((g) => g.id === id);

// ---- Attendance ----------------------------------------------------------

export function guestAttending(s: FormState, guestId: string): string[] {
  return s.data.events
    .filter((e) => s.statuses.get(respKey(guestId, e.id)) === 'attending')
    .map((e) => e.id);
}

export function partyAttending(s: FormState): string[] {
  return s.data.events
    .filter((e) => e.guest_ids.some((gid) => s.statuses.get(respKey(gid, e.id)) === 'attending'))
    .map((e) => e.id);
}

function showIfOk(showIf: ShowIf | null, attending: string[]): boolean {
  if (!showIf || Object.keys(showIf).length === 0) return true;
  if (showIf.attending === 'any') return attending.length > 0;
  if (showIf.attending === 'none') return attending.length === 0;
  if (showIf.attending_event) return attending.includes(showIf.attending_event);
  return true;
}

/** Does question q apply to this slot right now? (= private.answer_applies) */
export function applies(s: FormState, q: Question, guestId: string | null, eventId: string | null): boolean {
  if (q.scope === 'party') return !guestId && !eventId && showIfOk(q.show_if, partyAttending(s));
  if (!guestId) return false;
  const att = guestAttending(s, guestId);
  if (q.scope === 'guest') {
    if (eventId) return false;
    return q.show_if ? showIfOk(q.show_if, att) : att.length > 0;
  }
  if (!eventId) return false;
  if (q.event_id && q.event_id !== eventId) return false;
  if (!att.includes(eventId)) return false;
  return showIfOk(q.show_if, att);
}

export const partyQuestions = (s: FormState) => s.data.questions.filter((q) => q.scope === 'party');
export const guestQuestions = (s: FormState) => s.data.questions.filter((q) => q.scope === 'guest');
export const eventQuestions = (s: FormState, eventId: string) =>
  s.data.questions.filter((q) => q.scope === 'guest_event' && (!q.event_id || q.event_id === eventId));

/** Every slot where a question currently applies. */
export function applicableSlots(s: FormState) {
  const slots: { q: Question; guestId: string | null; eventId: string | null }[] = [];
  for (const q of s.data.questions) {
    if (q.scope === 'party') {
      if (applies(s, q, null, null)) slots.push({ q, guestId: null, eventId: null });
    } else if (q.scope === 'guest') {
      for (const g of s.data.guests) if (applies(s, q, g.id, null)) slots.push({ q, guestId: g.id, eventId: null });
    } else {
      for (const e of s.data.events) {
        for (const gid of e.guest_ids) if (applies(s, q, gid, e.id)) slots.push({ q, guestId: gid, eventId: e.id });
      }
    }
  }
  return slots;
}

// ---- Validation ----------------------------------------------------------

export function isEmpty(v: AnswerValue | undefined): boolean {
  return v === null || v === undefined || (typeof v === 'string' && v.trim() === '') || (Array.isArray(v) && v.length === 0);
}

export interface FormError {
  message: string;
  /** DOM id of the field to focus. */
  target: string;
}

/** Stable DOM ids so errors can focus the right control. */
export const fieldId = {
  status: (guestId: string, eventId: string) => `nd-st-${guestId}-${eventId}`,
  answer: (qid: string, guestId: string | null, eventId: string | null) =>
    `nd-q-${qid}-${guestId ?? 'p'}-${eventId ?? 'x'}`,
  plusOne: (guestId: string) => `nd-po-${guestId}`,
  bringing: (guestId: string) => `nd-bring-${guestId}`,
  email: 'nd-email',
  phone: 'nd-phone',
};

export const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

export function validate(s: FormState): FormError[] {
  const errors: FormError[] = [];
  for (const g of plusOnes(s)) {
    const host = guestById(s, g.plus_one_of ?? '');
    const many = plusOnes(s).length > 1;
    if (!s.bringing.has(g.id)) {
      errors.push({ message: many && host?.first_name ? `Is ${host.first_name} bringing a guest?` : 'Please let us know if you’re bringing a guest', target: fieldId.bringing(g.id) });
    } else if (s.bringing.get(g.id) && !s.names.get(g.id)?.first.trim()) {
      errors.push({ message: 'Please add your guest’s name', target: fieldId.plusOne(g.id) });
    }
  }
  for (const e of s.data.events) {
    for (const gid of visibleGuestIds(s, e.guest_ids)) {
      if (!s.statuses.has(respKey(gid, e.id))) {
        const g = guestById(s, gid)!;
        errors.push({ message: `Please respond for ${guestName(s, g)} — ${e.name}`, target: fieldId.status(gid, e.id) });
      }
    }
  }
  for (const { q, guestId, eventId } of applicableSlots(s)) {
    const v = s.answers.get(answerKey(q.id, guestId, eventId));
    const who = guestId ? ` (${guestName(s, guestById(s, guestId)!)})` : '';
    if (q.required && isEmpty(v)) {
      errors.push({ message: `Please answer: ${q.label}${who}`, target: fieldId.answer(q.id, guestId, eventId) });
    } else if (typeof v === 'string' && v.length > (q.type === 'short_text' ? 500 : 4000)) {
      errors.push({ message: `${q.label}${who} is too long`, target: fieldId.answer(q.id, guestId, eventId) });
    }
  }
  if (!s.data.party.has_phone) {
    if (!s.phone.trim()) errors.push({ message: 'Please add your phone number', target: fieldId.phone });
    else if (!fullPhone(s)) errors.push({ message: 'That phone number doesn’t look right. Please include the area code.', target: fieldId.phone });
  }
  if (s.email.trim() && !EMAIL_RE.test(s.email.trim())) {
    errors.push({ message: 'That email address doesn’t look right', target: fieldId.email });
  }
  return errors;
}

// ---- Payload -------------------------------------------------------------

export function buildPayload(s: FormState) {
  const responses = [];
  for (const e of s.data.events) {
    for (const gid of e.guest_ids) {
      const status = s.statuses.get(respKey(gid, e.id));
      if (status) responses.push({ guest_id: gid, event_id: e.id, status });
    }
  }
  const guests = s.data.guests
    .filter((g) => g.is_plus_one)
    .map((g) => {
      const n = s.bringing.get(g.id) ? s.names.get(g.id) ?? { first: '', last: '' } : { first: '', last: '' };
      return { guest_id: g.id, first_name: n.first.trim(), last_name: n.last.trim() };
    });
  // Send every applicable slot, including cleared ones (null = delete).
  const answers = applicableSlots(s).map(({ q, guestId, eventId }) => {
    const v = s.answers.get(answerKey(q.id, guestId, eventId));
    return { question_id: q.id, guest_id: guestId, event_id: eventId, value: isEmpty(v) ? null : v ?? null };
  });
  const email = s.email.trim();
  const phone = s.data.party.has_phone ? null : fullPhone(s);
  return { responses, guests, answers, ...(email ? { email } : {}), ...(phone ? { phone } : {}) };
}

/** Events at least one person in the party is attending (for the calendar). */
export const attendingEvents = (s: FormState): RsvpEvent[] => {
  const ids = partyAttending(s);
  return s.data.events.filter((e) => ids.includes(e.id));
};

// ---- Phone -----------------------------------------------------------------

export const COUNTRIES: { code: string; label: string }[] = [
  { code: '+1', label: 'US/CA +1' },
  { code: '+91', label: 'India +91' },
  { code: '+52', label: 'Mexico +52' },
  { code: '+44', label: 'UK +44' },
  { code: '+971', label: 'UAE +971' },
  { code: '+61', label: 'Australia +61' },
  { code: '', label: 'Other (+…)' },
];

/** The number in international form (+15551234567), or null if it can't be. */
export function fullPhone(s: Pick<FormState, 'phone' | 'country'>): string | null {
  const raw = s.phone.trim();
  let digits = raw.replace(/\D/g, '');
  let out: string;
  if (raw.startsWith('+')) out = '+' + digits;
  else if (raw.startsWith('00')) out = '+' + digits.slice(2);
  else if (!s.country) return null;
  else {
    if (s.country === '+1' && digits.length === 11 && digits.startsWith('1')) digits = digits.slice(1);
    if (s.country !== '+1') digits = digits.replace(/^0+/, '');   // drop a national trunk 0
    out = s.country + digits;
  }
  if (!/^\+[1-9]\d{6,14}$/.test(out)) return null;
  if (out.startsWith('+1') && out.length !== 12) return null;   // US/Canada: 10 digits
  return out;
}
