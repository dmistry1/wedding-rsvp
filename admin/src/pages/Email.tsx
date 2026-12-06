import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Badge, LoadState, useAction, useConfirm, useLoad, useToast } from '../components/ui';
import {
  ALL_AUDIENCE, AUDIENCE_LABEL, MERGE_FIELDS, matchesAudience, mergeContext, partyForEmail, partyRecipient,
  renderBulk, renderConfirmation, type Audience, type AudienceStatus, type Rendered,
} from '../lib/email';
import { DEV_LOCAL, devEmail, errorMessage, must, supabase } from '../lib/supabase';
import type { Campaign, EmailUsage, GuestList, OutboxRow, PartyRow, Settings } from '../lib/types';

type Tab = 'compose' | 'campaigns' | 'confirmation' | 'log' | 'setup';

async function load() {
  const [usage, settings, list, campaigns, log] = await Promise.all([
    must(supabase.rpc('admin_email_usage')) as Promise<EmailUsage>,
    must(supabase.from('settings').select('*').single()) as Promise<Settings>,
    must(supabase.rpc('admin_guest_list')) as Promise<GuestList>,
    must(supabase.rpc('admin_campaigns')) as Promise<Campaign[]>,
    must(supabase.from('email_outbox')
      .select('id, campaign_id, kind, to_email, to_name, subject, status, attempts, last_error, created_at, sent_at')
      .order('created_at', { ascending: false }).limit(200)) as Promise<OutboxRow[]>,
  ]);
  return { usage, settings, list, campaigns, log };
}
type Data = Awaited<ReturnType<typeof load>>;

/** Ask the edge function to send what's queued now (instead of waiting for the cron). */
async function sendNow() {
  const { data, error } = await supabase.functions.invoke('process-outbox', { body: {} });
  if (error) {
    // FunctionsHttpError carries the response; surface our JSON error text.
    const ctx = (error as { context?: Response }).context;
    const body = ctx ? await ctx.json().catch(() => null) : null;
    throw new Error(body?.error ?? error.message);
  }
  return data as { sent: number; failed: number; requeued: number; quota_hit: boolean };
}

export function EmailPage() {
  const { data, error, reload } = useLoad(load);
  const [tab, setTab] = useState<Tab>('compose');
  const toast = useToast();
  const [busy, setBusy] = useState(false);

  // While anything is queued or sending, refresh every 15s so progress moves.
  const pending = data ? data.usage.queued_bulk + data.usage.queued_confirmation + data.log.filter((r) => r.status === 'sending').length : 0;
  useEffect(() => {
    if (!pending) return;
    const t = setInterval(() => void reload(), 15000);
    return () => clearInterval(t);
  }, [pending, reload]);

  if (!data) return <LoadState error={error} onRetry={reload} />;
  const { usage, settings } = data;
  const configured = !!settings.email_from;

  const runNow = async () => {
    setBusy(true);
    try {
      const r = await sendNow();
      toast(`Sent ${r.sent}${r.failed ? `, ${r.failed} failed` : ''}${r.quota_hit ? ' (daily limit reached)' : ''}`);
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setBusy(false);
      await reload();
    }
  };

  const perDay = Math.max(usage.daily_limit - usage.reserve, 1);
  return (
    <div className="stack-lg">
      <div className="page-head">
        <h1>Email</h1>
        <div className="row">
          {DEV_LOCAL && <a className="btn" href="/dev/mail" target="_blank" rel="noreferrer">Local mail catcher</a>}
          <button className="btn btn-primary" onClick={runNow} disabled={busy || !configured}>
            {busy ? 'Sending…' : 'Send queued now'}
          </button>
        </div>
      </div>

      {!configured && (
        <div className="card notice" role="note">
          <strong>Email isn’t set up yet.</strong> Add a From address under <a href="#/email" onClick={() => setTab('setup')}>Setup</a>.
          Until then, emails wait in the queue and nothing is sent.
        </div>
      )}

      <section className="kpis" aria-label="Email usage">
        <div className="kpi">
          <div className="kpi-label">Sent today</div>
          <div className="kpi-value">{usage.used_today}<span className="kpi-of"> / {usage.daily_limit}</span></div>
          <div className="kpi-sub">Resets {new Date(usage.resets_at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</div>
        </div>
        <div className="kpi">
          <div className="kpi-label">Confirmations queued</div>
          <div className="kpi-value">{usage.queued_confirmation}</div>
          <div className="kpi-sub">Sent within minutes</div>
        </div>
        <div className="kpi">
          <div className="kpi-label">Bulk queued</div>
          <div className="kpi-value">{usage.queued_bulk}</div>
          <div className="kpi-sub">{usage.queued_bulk ? `~${Math.ceil(usage.queued_bulk / perDay)} day(s) at ${perDay}/day` : 'Nothing waiting'}</div>
        </div>
        <div className="kpi">
          <div className="kpi-label">Failed</div>
          <div className={`kpi-value ${usage.failed ? 'warn' : ''}`}>{usage.failed}</div>
          <div className="kpi-sub">{usage.failed ? <a href="#/email" onClick={() => setTab('log')}>See the log</a> : 'All good'}</div>
        </div>
      </section>

      <div className="tabs" role="tablist">
        {([['compose', 'Compose'], ['campaigns', `Campaigns (${data.campaigns.length})`], ['confirmation', 'Confirmation email'], ['log', 'Log'], ['setup', 'Setup']] as [Tab, string][])
          .map(([t, label]) => (
            <button key={t} role="tab" aria-selected={tab === t} onClick={() => setTab(t)}>{label}</button>
          ))}
      </div>

      {tab === 'compose' && <Compose data={data} reload={reload} onQueued={() => setTab('campaigns')} perDay={perDay} />}
      {tab === 'campaigns' && <Campaigns campaigns={data.campaigns} reload={reload} />}
      {tab === 'confirmation' && <ConfirmationTemplate key={JSON.stringify(settings)} data={data} reload={reload} />}
      {tab === 'log' && <Log rows={data.log} reload={reload} />}
      {tab === 'setup' && <Setup key={JSON.stringify(settings)} settings={settings} reload={reload} />}
    </div>
  );
}

// ---- compose -------------------------------------------------------------------------

const DEFAULT_BODY = `Hi {{first_names}},

We’re counting down to Los Cabos! If you haven’t yet, please RSVP by **{{deadline}}** so we can finalize headcounts with the resort.

[Open your RSVP]({{rsvp_url}})

Here’s what we have so far:

{{rsvp_status_summary}}

With love,
{{couple_names}}`;

function Compose({ data, reload, onQueued, perDay }: { data: Data; reload: () => Promise<void>; onQueued: () => void; perDay: number }) {
  const { list, settings } = data;
  const act = useAction();
  const toast = useToast();
  const { ask, dialog } = useConfirm();
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  const [name, setName] = useState('');
  const [subject, setSubject] = useState('A note from {{couple_names}}');
  const [body, setBody] = useState(DEFAULT_BODY);
  const [aud, setAud] = useState<Audience>(ALL_AUDIENCE);
  const [sample, setSample] = useState('');

  const tags = useMemo(() => [...new Set(list.parties.flatMap((p) => p.tags))].sort(), [list]);
  const matched = useMemo(() => list.parties.filter((p) => matchesAudience(p, list, aud)), [list, aud]);
  const withEmail = matched.filter((p) => partyRecipient(p));
  const noEmail = matched.filter((p) => !partyRecipient(p));
  // Two parties may share an address; the server sends once per address.
  const uniqueAddresses = new Set(withEmail.map((p) => partyRecipient(p)!)).size;

  const samples = withEmail.length ? withEmail : matched;
  const sampleParty = samples.find((p) => p.id === sample) ?? samples[0];
  const render = (p: PartyRow): Rendered => renderBulk({ subject, body }, mergeContext(p, list, settings));
  const preview = sampleParty ? render(sampleParty) : null;

  const insert = (field: string) => {
    const el = bodyRef.current;
    const token = `{{${field}}}`;
    if (!el) return setBody(body + token);
    const [a, b] = [el.selectionStart, el.selectionEnd];
    setBody(body.slice(0, a) + token + body.slice(b));
    requestAnimationFrame(() => { el.focus(); el.setSelectionRange(a + token.length, a + token.length); });
  };

  const enqueue = (campaignName: string, parties: PartyRow[], to?: string) =>
    must(supabase.rpc('admin_enqueue_campaign', {
      campaign: { name: campaignName, subject, body_template: body, audience_filter: to ? { test: to } : aud },
      messages: parties.map((p) => ({ to_email: to ?? partyRecipient(p), to_name: to ? null : p.label, party_id: p.id, ...render(p) })),
    }));

  const sendTest = async () => {
    const me = DEV_LOCAL ? devEmail() : (await supabase.auth.getUser()).data.user?.email;
    if (!me || !sampleParty) return;
    if (await act(() => enqueue(`Test: ${name || subject}`, [sampleParty], me), `Test queued to ${me}`)) {
      await sendNow().catch((e) => toast(errorMessage(e), 'error'));
      await reload();
    }
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const days = Math.ceil(uniqueAddresses / perDay);
    const ok = await ask(
      `Send to ${uniqueAddresses} ${uniqueAddresses === 1 ? 'address' : 'addresses'}?`,
      <>
        <p>“{renderBulk({ subject, body }, mergeContext(withEmail[0], list, settings)).subject}” to {withEmail.length} families ({AUDIENCE_LABEL[aud.status].toLowerCase()}).</p>
        {days > 1 && <p>With the free email plan’s limit this goes out over about <strong>{days} days</strong> ({perDay}/day, keeping room for RSVP confirmations).</p>}
        {noEmail.length > 0 && <p className="muted">{noEmail.length} matching families have no email and will be skipped.</p>}
      </>,
      'Queue emails',
    );
    if (!ok) return;
    if (await act(() => enqueue(name.trim() || subject, withEmail), 'Emails queued')) {
      sendNow().catch(() => {}); // start right away; the cron continues every 30 min
      await reload();
      onQueued();
    }
  };

  const setA = (k: keyof Audience) => (e: { target: { value: string } }) => setAud({ ...aud, [k]: e.target.value });
  return (
    <form className="compose" onSubmit={submit}>
      {dialog}
      <section className="card stack">
        <h2>Who</h2>
        <div className="filters">
          <label className="field"><span>RSVP status</span>
            <select value={aud.status} onChange={setA('status')}>
              {(Object.keys(AUDIENCE_LABEL) as AudienceStatus[]).map((k) => <option key={k} value={k}>{AUDIENCE_LABEL[k]}</option>)}
            </select></label>
          <label className="field"><span>Invited to</span>
            <select value={aud.event} onChange={setA('event')}>
              <option value="">Any event</option>
              {list.events.filter((e) => e.is_active).map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}
            </select></label>
          <label className="field"><span>Side</span>
            <select value={aud.side} onChange={setA('side')}>
              <option value="">Both sides</option><option value="bride">Bride</option><option value="groom">Groom</option><option value="both">Both</option>
            </select></label>
          <label className="field"><span>Tag</span>
            <select value={aud.tag} onChange={setA('tag')}>
              <option value="">Any tag</option>{tags.map((t) => <option key={t}>{t}</option>)}
            </select></label>
        </div>
        <p aria-live="polite">
          <strong>{withEmail.length}</strong> {withEmail.length === 1 ? 'family' : 'families'} will get this
          {uniqueAddresses !== withEmail.length && ` (${uniqueAddresses} unique addresses)`}.
          {noEmail.length > 0 && (
            <details className="inline-details"><summary>{noEmail.length} without an email</summary>
              <p className="muted">{noEmail.map((p) => p.label).join(', ')}</p></details>
          )}
        </p>
      </section>

      <div className="grid-2">
        <section className="card stack">
          <h2>Message</h2>
          <label className="field"><span>Campaign name (only you see this)</span>
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. RSVP reminder #1" /></label>
          <label className="field"><span>Subject</span><input required value={subject} onChange={(e) => setSubject(e.target.value)} /></label>
          <label className="field"><span>Message</span>
            <textarea ref={bodyRef} required rows={14} value={body} onChange={(e) => setBody(e.target.value)} /></label>
          <div className="row">
            <span className="muted small">Insert:</span>
            {MERGE_FIELDS.map((f) => <button type="button" key={f} className="btn btn-sm chip" onClick={() => insert(f)}>{`{{${f}}}`}</button>)}
          </div>
          <p className="muted small">Formatting: <code>**bold**</code>, <code>*italic*</code>, <code>[link text](https://…)</code>, lines starting with <code>- </code> for lists, <code># </code> for headings.</p>
        </section>

        <section className="card stack">
          <div className="card-head">
            <h2>Preview</h2>
            {samples.length > 0 && (
              <select aria-label="Preview as" value={sampleParty?.id} onChange={(e) => setSample(e.target.value)}>
                {samples.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
              </select>
            )}
          </div>
          {preview ? (
            <>
              <div className="preview-subject"><span className="muted">Subject:</span> {preview.subject}</div>
              <iframe className="email-preview" title="Email preview" sandbox="" srcDoc={preview.html} />
            </>
          ) : <p className="muted">No families match.</p>}
        </section>
      </div>

      <div className="row-end">
        <button type="button" className="btn" onClick={sendTest} disabled={!sampleParty || !data.settings.email_from}>Send me a test</button>
        <button className="btn btn-primary" disabled={!withEmail.length}>Queue {uniqueAddresses} {uniqueAddresses === 1 ? 'email' : 'emails'}</button>
      </div>
    </form>
  );
}

// ---- campaigns -------------------------------------------------------------------------

function Campaigns({ campaigns, reload }: { campaigns: Campaign[]; reload: () => Promise<void> }) {
  const act = useAction();
  if (!campaigns.length) return <p className="muted">No campaigns yet. Write one under Compose.</p>;
  const retry = async (c: Campaign) => {
    if (await act(async () => {
      const n = await must(supabase.rpc('admin_retry_failed', { campaign_id: c.id }));
      await sendNow().catch(() => {});
      return n;
    }, 'Failed emails re-queued')) await reload();
  };
  return (
    <section className="card">
      <div className="table-wrap">
        <table className="table">
          <thead><tr><th>Campaign</th><th>Created</th><th>Progress</th><th className="num">Sent</th><th className="num">Queued</th><th className="num">Failed</th><th /></tr></thead>
          <tbody>
            {campaigns.map((c) => (
              <tr key={c.id}>
                <th>{c.name}<div className="muted small">{c.subject}</div></th>
                <td className="small">{new Date(c.created_at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}<div className="muted">{c.created_by}</div></td>
                <td style={{ minWidth: 140 }}>
                  <div className="progress" role="progressbar" aria-label={`${c.name} progress`} aria-valuenow={c.sent} aria-valuemax={c.total}>
                    <div style={{ width: `${c.total ? (100 * c.sent) / c.total : 0}%` }} />
                  </div>
                  <div className="muted small">{c.sent} of {c.total}</div>
                </td>
                <td className="num">{c.sent}</td>
                <td className="num">{c.queued + c.sending}</td>
                <td className="num">{c.failed ? <strong className="warn">{c.failed}</strong> : 0}</td>
                <td>{c.failed > 0 && <button className="btn btn-sm" onClick={() => retry(c)}>Retry failed</button>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

// ---- confirmation template ---------------------------------------------------------------

function ConfirmationTemplate({ data, reload }: { data: Data; reload: () => Promise<void> }) {
  const { settings: s, list } = data;
  const act = useAction();
  const [f, setF] = useState({ enabled: s.confirmation_email_enabled, subject: s.confirmation_subject, intro: s.confirmation_intro ?? '' });
  const responded = list.parties.filter((p) => p.guests.some((g) => g.invitations.some((i) => i.status)));
  const [sample, setSample] = useState(responded[0]?.id ?? '');
  const party = responded.find((p) => p.id === sample) ?? responded[0];
  const preview = party
    ? renderConfirmation(partyForEmail(party, list), { ...s, confirmation_subject: f.subject, confirmation_intro: f.intro.trim() || null })
    : null;

  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (await act(() => must(supabase.from('settings').update({
      confirmation_email_enabled: f.enabled, confirmation_subject: f.subject.trim(), confirmation_intro: f.intro.trim() || null,
    }).eq('id', true)), 'Confirmation email saved')) await reload();
  };

  return (
    <div className="grid-2">
      <form className="card stack" onSubmit={save}>
        <h2>Confirmation email</h2>
        <p className="muted">Sent automatically after a guest submits or updates their RSVP, if their family has an email.
          It always shows their latest answers. Several quick edits produce one email.</p>
        <label className="check"><input type="checkbox" checked={f.enabled} onChange={(e) => setF({ ...f, enabled: e.target.checked })} /> Send confirmation emails</label>
        <label className="field"><span>Subject</span><input required value={f.subject} onChange={(e) => setF({ ...f, subject: e.target.value })} /></label>
        <label className="field"><span>Opening message (optional)</span>
          <textarea rows={5} value={f.intro} placeholder="Leave blank for the default thank-you." onChange={(e) => setF({ ...f, intro: e.target.value })} />
          <small className="muted">Replaces the default greeting and thank-you, so include your own greeting. You can use {'{{first_names}}'}, {'{{party_label}}'} and {'{{couple_names}}'}. Their RSVP details are added below it automatically.</small></label>
        <div><button className="btn btn-primary">Save</button></div>
      </form>
      <section className="card stack">
        <div className="card-head">
          <h2>Preview</h2>
          {responded.length > 0 && (
            <select aria-label="Preview as" value={party?.id} onChange={(e) => setSample(e.target.value)}>
              {responded.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
            </select>
          )}
        </div>
        {preview ? (
          <>
            <div className="preview-subject"><span className="muted">Subject:</span> {preview.subject}</div>
            <iframe className="email-preview tall" title="Confirmation preview" sandbox="" srcDoc={preview.html} />
          </>
        ) : <p className="muted">Once someone RSVPs you’ll see their confirmation here.</p>}
      </section>
    </div>
  );
}

// ---- log -------------------------------------------------------------------------------

const STATUS_KIND: Record<OutboxRow['status'], string> = { queued: 'partial', sending: 'partial', sent: 'responded', failed: 'pending' };

function Log({ rows, reload }: { rows: OutboxRow[]; reload: () => Promise<void> }) {
  const act = useAction();
  const [filter, setFilter] = useState<'' | OutboxRow['status']>('');
  const [kind, setKind] = useState<'' | OutboxRow['kind']>('');
  const shown = rows.filter((r) => (!filter || r.status === filter) && (!kind || r.kind === kind));
  const failedConf = rows.filter((r) => r.kind === 'confirmation' && r.status === 'failed').length;
  return (
    <section className="card stack">
      <div className="card-head">
        <div className="row">
          <select aria-label="Status" value={filter} onChange={(e) => setFilter(e.target.value as typeof filter)}>
            <option value="">Any status</option><option value="queued">Queued</option><option value="sending">Sending</option>
            <option value="sent">Sent</option><option value="failed">Failed</option>
          </select>
          <select aria-label="Type" value={kind} onChange={(e) => setKind(e.target.value as typeof kind)}>
            <option value="">All types</option><option value="confirmation">Confirmations</option><option value="bulk">Bulk</option>
          </select>
          <span className="muted small">Latest 200</span>
        </div>
        {failedConf > 0 && (
          <button className="btn btn-sm" onClick={async () => {
            if (await act(async () => { await must(supabase.rpc('admin_retry_failed', { campaign_id: null })); await sendNow().catch(() => {}); }, 'Failed confirmations re-queued')) await reload();
          }}>Retry {failedConf} failed confirmations</button>
        )}
      </div>
      <div className="table-wrap">
        <table className="table compact">
          <thead><tr><th>When</th><th>Type</th><th>To</th><th>Subject</th><th>Status</th><th>Details</th></tr></thead>
          <tbody>
            {shown.map((r) => (
              <tr key={r.id}>
                <td className="small nowrap">{new Date(r.sent_at ?? r.created_at).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })}</td>
                <td className="small">{r.kind === 'confirmation' ? 'Confirmation' : 'Bulk'}</td>
                <td className="small">{r.to_name && <div>{r.to_name}</div>}<span className="muted">{r.to_email}</span></td>
                <td className="small">{r.subject ?? <span className="muted">(written when sent)</span>}</td>
                <td><Badge kind={STATUS_KIND[r.status]}>{r.status}</Badge></td>
                <td className="small muted error-text">{r.last_error ?? (r.attempts > 1 ? `${r.attempts} attempts` : '')}</td>
              </tr>
            ))}
            {!shown.length && <tr><td colSpan={6} className="muted">Nothing here.</td></tr>}
          </tbody>
        </table>
      </div>
    </section>
  );
}

// ---- setup -------------------------------------------------------------------------------

function Setup({ settings: s, reload }: { settings: Settings; reload: () => Promise<void> }) {
  const act = useAction();
  const [f, setF] = useState({
    email_from: s.email_from ?? '', reply_to_email: s.reply_to_email ?? '',
    daily_email_limit: String(s.daily_email_limit), daily_email_reserve: String(s.daily_email_reserve),
  });
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const save = async (e: FormEvent) => {
    e.preventDefault();
    const limit = Number(f.daily_email_limit), reserve = Number(f.daily_email_reserve);
    if (reserve >= limit) return void act(async () => { throw new Error('The reserve must be smaller than the daily limit.'); });
    if (await act(() => must(supabase.from('settings').update({
      email_from: f.email_from.trim().toLowerCase() || null, reply_to_email: f.reply_to_email.trim().toLowerCase() || null,
      daily_email_limit: limit, daily_email_reserve: reserve,
    }).eq('id', true)), 'Email settings saved')) await reload();
  };
  return (
    <form className="card stack" onSubmit={save}>
      <h2>Sending</h2>
      <div className="form-grid">
        <label className="field"><span>From address</span>
          <input type="email" value={f.email_from} placeholder="rsvp@yourdomain.com" onChange={set('email_from')} />
          <small className="muted">Must be on a domain you’ve verified in Resend. Guests see “{s.couple_names} &lt;address&gt;”.</small></label>
        <label className="field"><span>Reply-to address</span>
          <input type="email" value={f.reply_to_email} placeholder={s.contact_email ?? ''} onChange={set('reply_to_email')} />
          <small className="muted">Where guest replies go. Defaults to the contact email.</small></label>
        <label className="field"><span>Daily sending limit</span>
          <input type="number" min={1} max={100000} required value={f.daily_email_limit} onChange={set('daily_email_limit')} />
          <small className="muted">Resend’s free plan allows 100 a day (and 3,000 a month).</small></label>
        <label className="field"><span>Kept free for confirmations</span>
          <input type="number" min={0} required value={f.daily_email_reserve} onChange={set('daily_email_reserve')} />
          <small className="muted">Bulk emails never use these, so guests who RSVP late in the day still get their confirmation.</small></label>
      </div>
      <div><button className="btn btn-primary">Save</button></div>
    </form>
  );
}
