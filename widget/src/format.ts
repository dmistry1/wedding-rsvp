// Date formatting in the venue's timezone, day grouping, and .ics export.
import type { AnswerValue, Question, RsvpEvent } from './types';

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function fmt(tz: string, opts: Intl.DateTimeFormatOptions) {
  const k = tz + JSON.stringify(opts);
  let f = fmtCache.get(k);
  if (!f) {
    try {
      f = new Intl.DateTimeFormat('en-US', { ...opts, timeZone: tz });
    } catch {
      f = new Intl.DateTimeFormat('en-US', opts); // unknown tz: fall back to local
    }
    fmtCache.set(k, f);
  }
  return f;
}

/** "Thursday, September 30" */
export const formatDay = (iso: string, tz: string) =>
  fmt(tz, { weekday: 'long', month: 'long', day: 'numeric' }).format(new Date(iso));

/** "10:00 AM" */
export const formatTime = (iso: string, tz: string) =>
  fmt(tz, { hour: 'numeric', minute: '2-digit' }).format(new Date(iso));

/** "July 15, 2027" */
export const formatDate = (iso: string, tz: string) =>
  fmt(tz, { month: 'long', day: 'numeric', year: 'numeric' }).format(new Date(iso));

/** "10:00 AM – 12:30 PM" */
export function formatTimeRange(e: RsvpEvent, tz: string) {
  return e.ends_at ? `${formatTime(e.starts_at, tz)} – ${formatTime(e.ends_at, tz)}` : formatTime(e.starts_at, tz);
}

/** Group events by calendar day in the venue timezone, in order. */
export function groupByDay(events: RsvpEvent[], tz: string) {
  const dayKey = fmt(tz, { year: 'numeric', month: '2-digit', day: '2-digit' });
  const groups: { key: string; label: string; events: RsvpEvent[] }[] = [];
  const sorted = [...events].sort((a, b) => a.starts_at.localeCompare(b.starts_at));
  for (const e of sorted) {
    const key = dayKey.format(new Date(e.starts_at));
    let g = groups.find((x) => x.key === key);
    if (!g) groups.push((g = { key, label: formatDay(e.starts_at, tz), events: [] }));
    g.events.push(e);
  }
  return groups;
}

/** Display an answer value for summaries. */
export function formatAnswer(q: Question, v: AnswerValue): string {
  if (v === null || v === undefined || v === '') return '—';
  if (q.type === 'yes_no') return v ? 'Yes' : 'No';
  if (Array.isArray(v)) return v.join(', ');
  if (q.type === 'date' && typeof v === 'string') {
    const [y, m, d] = v.split('-').map(Number);
    return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-US', {
      timeZone: 'UTC', month: 'long', day: 'numeric', year: 'numeric',
    });
  }
  return String(v);
}

// ---- Calendar (.ics) ------------------------------------------------------

const icsDate = (iso: string) => new Date(iso).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
// RFC 5545 text escaping + 75-octet line folding (approximated by chars).
const esc = (s: string) => s.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
const fold = (line: string) => line.match(/.{1,73}/g)!.join('\r\n ');

export function buildIcs(events: RsvpEvent[], coupleNames: string): string {
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//ND RSVP//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH'];
  const stamp = icsDate(new Date().toISOString());
  for (const e of events) {
    const end = e.ends_at ?? new Date(new Date(e.starts_at).getTime() + 2 * 3600_000).toISOString();
    const desc = [e.description, e.attire ? `Attire: ${e.attire}` : ''].filter(Boolean).join('\n\n');
    lines.push(
      'BEGIN:VEVENT',
      `UID:${e.id}@nd-rsvp`,
      `DTSTAMP:${stamp}`,
      `DTSTART:${icsDate(e.starts_at)}`,
      `DTEND:${icsDate(end)}`,
      fold(`SUMMARY:${esc(`${e.name} · ${coupleNames}`)}`),
      ...(e.venue || e.address ? [fold(`LOCATION:${esc([e.venue, e.address].filter(Boolean).join(', '))}`)] : []),
      ...(desc ? [fold(`DESCRIPTION:${esc(desc)}`)] : []),
      'END:VEVENT',
    );
  }
  lines.push('END:VCALENDAR');
  return lines.join('\r\n') + '\r\n';
}

export function downloadFile(filename: string, content: string, type: string) {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a); // must be in the light DOM for some browsers
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
