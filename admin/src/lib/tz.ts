// Times are stored in UTC and shown/edited in the venue timezone
// (settings.timezone, e.g. America/Mazatlan), whatever the admin's own
// computer timezone is.

function parts(date: Date, tz: string) {
  const f = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const o: Record<string, number> = {};
  for (const p of f.formatToParts(date)) if (p.type !== 'literal') o[p.type] = Number(p.value);
  return o;
}

/** Offset (ms) of `tz` from UTC at that instant. */
function offsetAt(date: Date, tz: string) {
  const p = parts(date, tz);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(date.getTime() / 1000) * 1000;
}

/** ISO instant -> "YYYY-MM-DDTHH:mm" wall time in tz (for <input type=datetime-local>). */
export function toZonedInput(iso: string | null | undefined, tz: string): string {
  if (!iso) return '';
  const p = parts(new Date(iso), tz);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}`;
}

/** "YYYY-MM-DDTHH:mm" wall time in tz -> ISO instant. */
export function fromZonedInput(local: string, tz: string): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(local);
  if (!m) return null;
  const asUtc = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
  // Two passes handle DST edges.
  let t = asUtc - offsetAt(new Date(asUtc), tz);
  t = asUtc - offsetAt(new Date(t), tz);
  return new Date(t).toISOString();
}

export function formatInTz(iso: string | null | undefined, tz: string, opts: Intl.DateTimeFormatOptions): string {
  if (!iso) return '—';
  try {
    return new Intl.DateTimeFormat('en-US', { ...opts, timeZone: tz }).format(new Date(iso));
  } catch {
    return new Date(iso).toLocaleString();
  }
}

export const fmtDateTime = (iso: string | null | undefined, tz: string) =>
  formatInTz(iso, tz, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

export function relativeTime(iso: string): string {
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  if (s < 86400 * 30) return `${Math.floor(s / 86400)}d ago`;
  return new Date(iso).toLocaleDateString();
}
