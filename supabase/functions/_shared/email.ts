// Email rendering shared by the process-outbox edge function (Deno) and the
// admin UI (Vite). Pure TypeScript: no Deno or DOM APIs.
//
// - Merge fields: {{party_label}} {{first_names}} {{rsvp_status_summary}}
//                 {{rsvp_url}} {{deadline}} {{couple_names}}
// - A deliberately small Markdown subset (headings, paragraphs, lists,
//   **bold**, *italic*, [links](https://…)). All text is HTML-escaped first,
//   so guest-entered names/answers can never inject markup.

export const MERGE_FIELDS = ['party_label', 'first_names', 'rsvp_status_summary', 'rsvp_url', 'deadline', 'couple_names'] as const;
export type MergeField = (typeof MERGE_FIELDS)[number];

export interface StatusLine {
  name: string;
  events: { name: string; status: 'attending' | 'declined' | null }[];
}

export interface MergeContext {
  party_label: string;
  first_names: string[];
  status: StatusLine[];
  rsvp_url: string;
  deadline: string | null;    // ISO
  couple_names: string;
  timezone: string;
}

export interface Rendered {
  subject: string;
  html: string;
  text: string;
}

// ---- helpers ------------------------------------------------------------------

export const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/** "Raj", "Raj & Anjali", "Raj, Anjali & Kiaan" */
export function joinNames(names: string[]): string {
  const n = names.filter(Boolean);
  if (n.length <= 1) return n[0] ?? '';
  return `${n.slice(0, -1).join(', ')} & ${n[n.length - 1]}`;
}

function formatDate(iso: string | null, tz: string, opts: Intl.DateTimeFormatOptions): string {
  if (!iso) return '';
  try {
    return new Intl.DateTimeFormat('en-US', { ...opts, timeZone: tz }).format(new Date(iso));
  } catch {
    return new Date(iso).toUTCString();
  }
}
const longDate = (iso: string | null, tz: string) => formatDate(iso, tz, { month: 'long', day: 'numeric', year: 'numeric' });
const dayTime = (iso: string, tz: string) =>
  formatDate(iso, tz, { weekday: 'long', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' });

const STATUS_TEXT = { attending: 'Attending', declined: 'Not attending' } as const;

function statusSummary(lines: StatusLine[], mode: 'html' | 'text'): string {
  const responded = lines.some((l) => l.events.some((e) => e.status));
  if (!responded) return mode === 'html' ? '<p>We haven’t received your RSVP yet.</p>' : 'We haven’t received your RSVP yet.';
  if (mode === 'text') {
    return lines
      .map((l) => `${l.name}: ${l.events.map((e) => `${e.name} – ${e.status ? STATUS_TEXT[e.status] : 'no response yet'}`).join('; ')}`)
      .join('\n');
  }
  return `<ul style="padding-left:18px;margin:8px 0">${lines
    .map((l) => `<li style="margin:4px 0"><strong>${escapeHtml(l.name)}</strong>: ${l.events
      .map((e) => `${escapeHtml(e.name)} – ${e.status ? STATUS_TEXT[e.status] : '<em>no response yet</em>'}`)
      .join('; ')}</li>`)
    .join('')}</ul>`;
}

function mergeValues(ctx: MergeContext, mode: 'html' | 'text'): Record<MergeField, string> {
  const esc = mode === 'html' ? escapeHtml : (s: string) => s;
  return {
    party_label: esc(ctx.party_label),
    first_names: esc(joinNames(ctx.first_names)),
    rsvp_status_summary: statusSummary(ctx.status, mode),
    rsvp_url: esc(ctx.rsvp_url),
    deadline: esc(ctx.deadline ? longDate(ctx.deadline, ctx.timezone) : ''),
    couple_names: esc(ctx.couple_names),
  };
}

const fill = (s: string, values: Record<string, string>) =>
  s.replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (m, k: string) => (k in values ? values[k] : m));

// ---- markdown (small, safe subset) -----------------------------------------------

function inline(s: string): string {
  // s is already HTML-escaped. Links: only http(s), mailto, or a {{merge}} URL.
  return s
    .replace(/\[([^\]]+)\]\(((?:https?:\/\/|mailto:)[^\s)]+|\{\{\s*[a-z_]+\s*\}\})\)/g,
      (_m, text: string, url: string) => `<a href="${url}" style="color:#6b2737">${text}</a>`)
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>');
}

export function markdownToHtml(md: string): string {
  const blocks = escapeHtml(md.replace(/\r\n/g, '\n')).split(/\n{2,}/);
  return blocks
    .map((block) => {
      const b = block.trim();
      if (!b) return '';
      // Merge-field-only line that expands to block HTML (status summary).
      if (/^\{\{\s*rsvp_status_summary\s*\}\}$/.test(b)) return b;
      const h = /^(#{1,3})\s+(.*)$/.exec(b);
      if (h) {
        const size = [0, 22, 18, 16][h[1].length];
        return `<h${h[1].length} style="font-family:Georgia,serif;font-weight:400;font-size:${size}px;margin:20px 0 8px">${inline(h[2])}</h${h[1].length}>`;
      }
      const lines = b.split('\n');
      if (lines.every((l) => /^\s*[-*]\s+/.test(l))) {
        return `<ul style="padding-left:18px;margin:8px 0">${lines.map((l) => `<li style="margin:4px 0">${inline(l.replace(/^\s*[-*]\s+/, ''))}</li>`).join('')}</ul>`;
      }
      return `<p style="margin:0 0 14px">${lines.map(inline).join('<br>')}</p>`;
    })
    .join('\n');
}

/** Plain-text version of the markdown subset. */
export function markdownToText(md: string): string {
  return md
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1 ($2)')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1$2')
    .replace(/^#{1,3}\s+/gm, '')
    .replace(/^\s*[-*]\s+/gm, '• ');
}

// ---- layout ---------------------------------------------------------------------

function layout(opts: { couple_names: string; body: string; preheader?: string; button?: { text: string; url: string }; footer?: string }): string {
  const btn = opts.button
    ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:24px auto 8px"><tr><td style="background:#6b2737;border-radius:999px">
         <a href="${escapeHtml(opts.button.url)}" style="display:inline-block;padding:13px 26px;color:#ffffff;text-decoration:none;font-weight:600;font-size:15px">${escapeHtml(opts.button.text)}</a>
       </td></tr></table>`
    : '';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(opts.couple_names)}</title></head>
<body style="margin:0;padding:0;background:#f7f2ec">
${opts.preheader ? `<div style="display:none;max-height:0;overflow:hidden;opacity:0">${escapeHtml(opts.preheader)}</div>` : ''}
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f7f2ec;padding:24px 12px">
<tr><td align="center">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#ffffff;border:1px solid #e7ded6;border-radius:12px">
    <tr><td style="padding:32px 32px 8px;text-align:center">
      <div style="font-family:Georgia,'Times New Roman',serif;font-size:28px;color:#2b2523">${escapeHtml(opts.couple_names)}</div>
      <div style="width:48px;height:1px;background:#c9a9b1;margin:14px auto 0"></div>
    </td></tr>
    <tr><td style="padding:16px 32px 28px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.55;color:#2b2523">
      ${opts.body}
      ${btn}
    </td></tr>
  </table>
  ${opts.footer ? `<p style="font-family:Arial,sans-serif;font-size:12px;color:#8a817c;margin:16px 0 0">${opts.footer}</p>` : ''}
</td></tr>
</table>
</body></html>`;
}

// ---- bulk -----------------------------------------------------------------------------

export function renderBulk(template: { subject: string; body: string }, ctx: MergeContext): Rendered {
  const htmlValues = mergeValues(ctx, 'html');
  const textValues = mergeValues(ctx, 'text');
  return {
    subject: fill(template.subject, textValues).replace(/\s+/g, ' ').trim(),
    html: layout({ couple_names: ctx.couple_names, body: fill(markdownToHtml(template.body), htmlValues) }),
    text: `${fill(markdownToText(template.body), textValues)}\n\n— ${ctx.couple_names}\n`,
  };
}

// ---- confirmation ------------------------------------------------------------------

/** Shape returned by the rsvp_get_party() RPC (only the parts used here). */
export interface PartyForEmail {
  party: { id: string; label: string };
  guests: { id: string; first_name: string | null; last_name: string | null; is_plus_one: boolean; plus_one_of: string | null }[];
  events: { id: string; name: string; starts_at: string; venue: string | null; address: string | null; attire: string | null; guest_ids: string[] }[];
  responses: { guest_id: string; event_id: string; status: 'attending' | 'declined' }[];
  questions: { id: string; label: string; type: string; scope: 'party' | 'guest' | 'guest_event'; event_id: string | null }[];
  answers: { question_id: string; guest_id: string | null; event_id: string | null; value: unknown }[];
}

export interface ConfirmationSettings {
  couple_names: string;
  timezone: string;
  rsvp_page_url: string | null;
  contact_email: string | null;
  confirmation_subject: string;
  confirmation_intro: string | null;
  rsvp_deadline: string | null;
}

export function rsvpLink(pageUrl: string | null, partyId: string): string {
  return pageUrl ? `${pageUrl.replace(/#.*$/, '')}#rsvp=${partyId}` : '';
}

function answerText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (Array.isArray(value)) return value.join(', ');
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const [y, m, d] = value.split('-').map(Number);
    return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'long', day: 'numeric', year: 'numeric' });
  }
  return String(value);
}

export function renderConfirmation(p: PartyForEmail, s: ConfirmationSettings): Rendered {
  const tz = s.timezone;
  const nameOf = (gid: string) => {
    const g = p.guests.find((x) => x.id === gid);
    if (!g) return 'Guest';
    const n = `${g.first_name ?? ''} ${g.last_name ?? ''}`.trim();
    if (n) return n;
    const host = p.guests.find((x) => x.id === g.plus_one_of);
    return host?.first_name ? `Guest of ${host.first_name}` : 'Guest';
  };
  const statusOf = (gid: string, eid: string) => p.responses.find((r) => r.guest_id === gid && r.event_id === eid)?.status ?? null;
  const qLabel = (qid: string) => p.questions.find((q) => q.id === qid)?.label ?? '';
  const answersFor = (gid: string | null, eid: string | null) =>
    p.answers.filter((a) => a.guest_id === gid && a.event_id === eid && qLabel(a.question_id) && answerText(a.value));

  const attendingAny = p.responses.some((r) => r.status === 'attending');
  const url = rsvpLink(s.rsvp_page_url, p.party.id);
  const firstNames = p.guests.filter((g) => !g.is_plus_one && g.first_name).map((g) => g.first_name!);
  const values = { couple_names: s.couple_names, party_label: p.party.label, first_names: joinNames(firstNames) };

  // --- HTML
  // A custom opening message replaces the default greeting + thank-you entirely.
  let body = s.confirmation_intro
    ? fill(markdownToHtml(s.confirmation_intro), Object.fromEntries(Object.entries(values).map(([k, v]) => [k, escapeHtml(v)])))
    : `<p style="margin:0 0 14px">Dear ${escapeHtml(values.first_names || p.party.label)},</p><p style="margin:0 0 14px">${attendingAny ? 'Thank you for your RSVP. We can’t wait to celebrate with you!' : 'Thank you for letting us know. You’ll be missed!'} Here’s what we have for you:</p>`;

  const events = [...p.events].sort((a, b) => a.starts_at.localeCompare(b.starts_at));
  for (const e of events) {
    const rows = e.guest_ids.map((gid) => {
      const st = statusOf(gid, e.id);
      const extras = answersFor(gid, e.id)
        .map((a) => `<div style="color:#6f6763;font-size:13px">${escapeHtml(qLabel(a.question_id))}: ${escapeHtml(answerText(a.value))}</div>`).join('');
      return `<tr><td style="padding:6px 0;border-top:1px solid #f0e9e3">${escapeHtml(nameOf(gid))}${extras}</td>
        <td style="padding:6px 0;border-top:1px solid #f0e9e3;text-align:right;white-space:nowrap;color:${st === 'attending' ? '#2f6b3a' : '#6f6763'}">${st ? STATUS_TEXT[st] : 'No response'}</td></tr>`;
    }).join('');
    const meta = [dayTime(e.starts_at, tz), e.venue].filter(Boolean).map((x) => escapeHtml(x!)).join(' · ');
    body += `<div style="margin:18px 0;padding:16px 18px;border:1px solid #e7ded6;border-radius:10px">
      <div style="font-family:Georgia,serif;font-size:20px">${escapeHtml(e.name)}</div>
      <div style="color:#6f6763;font-size:13px;margin:2px 0 8px">${meta}${e.attire ? `<br>Attire: ${escapeHtml(e.attire)}` : ''}</div>
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="font-size:14px">${rows}</table></div>`;
  }

  const guestAnswers = p.guests
    .map((g) => ({ name: nameOf(g.id), items: answersFor(g.id, null) }))
    .filter((x) => x.items.length);
  const partyAnswers = answersFor(null, null);
  if (guestAnswers.length || partyAnswers.length) {
    body += `<div style="margin:18px 0"><div style="font-family:Georgia,serif;font-size:18px;margin-bottom:6px">Your details</div><ul style="padding-left:18px;margin:0;font-size:14px">`;
    for (const a of partyAnswers) body += `<li>${escapeHtml(qLabel(a.question_id))}: ${escapeHtml(answerText(a.value))}</li>`;
    for (const g of guestAnswers) {
      for (const a of g.items) body += `<li>${escapeHtml(g.name)}: ${escapeHtml(qLabel(a.question_id))}: ${escapeHtml(answerText(a.value))}</li>`;
    }
    body += '</ul></div>';
  }
  if (s.rsvp_deadline) {
    body += `<p style="margin:14px 0 0;color:#6f6763;font-size:14px">Need to make a change? You can update your RSVP until ${escapeHtml(longDate(s.rsvp_deadline, tz))}.</p>`;
  }
  const footer = s.contact_email
    ? `Questions? Reply to this email or write to <a href="mailto:${escapeHtml(s.contact_email)}" style="color:#8a817c">${escapeHtml(s.contact_email)}</a>.`
    : undefined;

  // --- text
  const lines: string[] = s.confirmation_intro
    ? [fill(markdownToText(s.confirmation_intro), values)]
    : [`Dear ${values.first_names || p.party.label},`, '', attendingAny
      ? 'Thank you for your RSVP. We can’t wait to celebrate with you! Here’s what we have for you:'
      : 'Thank you for letting us know. You’ll be missed! Here’s what we have for you:'];
  for (const e of events) {
    lines.push('', `${e.name.toUpperCase()}: ${dayTime(e.starts_at, tz)}${e.venue ? `, ${e.venue}` : ''}`);
    if (e.attire) lines.push(`Attire: ${e.attire}`);
    for (const gid of e.guest_ids) {
      const st = statusOf(gid, e.id);
      lines.push(`  - ${nameOf(gid)}: ${st ? STATUS_TEXT[st] : 'No response'}`);
      for (const a of answersFor(gid, e.id)) lines.push(`      ${qLabel(a.question_id)}: ${answerText(a.value)}`);
    }
  }
  if (guestAnswers.length || partyAnswers.length) {
    lines.push('', 'YOUR DETAILS');
    for (const a of partyAnswers) lines.push(`  - ${qLabel(a.question_id)}: ${answerText(a.value)}`);
    for (const g of guestAnswers) for (const a of g.items) lines.push(`  - ${g.name}: ${qLabel(a.question_id)}: ${answerText(a.value)}`);
  }
  if (url) lines.push('', `View or update your RSVP: ${url}`);
  if (s.contact_email) lines.push(`Questions? Write to ${s.contact_email}`);
  lines.push('', `— ${s.couple_names}`);

  return {
    subject: fill(s.confirmation_subject || 'Your RSVP for {{couple_names}}', values),
    html: layout({
      couple_names: s.couple_names,
      preheader: `Your RSVP for ${s.couple_names}'s wedding`,
      body,
      button: url ? { text: 'View or update your RSVP', url } : undefined,
      footer,
    }),
    text: lines.join('\n') + '\n',
  };
}
