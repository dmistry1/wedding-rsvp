import { useState, type FormEvent } from 'react';
import { LoadState, useAction, useConfirm, useLoad } from '../components/ui';
import { must, supabase } from '../lib/supabase';
import { fromZonedInput, toZonedInput } from '../lib/tz';
import type { Settings } from '../lib/types';

async function load() {
  const [settings, admins] = await Promise.all([
    must(supabase.from('settings').select('*').single()) as Promise<Settings>,
    must(supabase.from('admins').select('email, created_at').order('created_at')) as Promise<{ email: string; created_at: string }[]>,
  ]);
  return { settings, admins };
}

export function SettingsPage() {
  const { data, error, reload } = useLoad(load);
  if (!data) return <LoadState error={error} onRetry={reload} />;
  return (
    <div className="stack-lg">
      <h1>Settings</h1>
      <RsvpSettings key={JSON.stringify(data.settings)} settings={data.settings} reload={reload} />
      <Admins admins={data.admins} reload={reload} />
    </div>
  );
}

function RsvpSettings({ settings: s, reload }: { settings: Settings; reload: () => Promise<void> }) {
  const act = useAction();
  const { ask, dialog } = useConfirm();
  const [f, setF] = useState({
    couple_names: s.couple_names, deadline: toZonedInput(s.rsvp_deadline, s.timezone), timezone: s.timezone,
    rsvp_page_url: s.rsvp_page_url ?? '', whatsapp_message: s.whatsapp_message, max_guests: String(s.max_guests),
  });
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const deadlinePassed = s.rsvp_deadline && new Date(s.rsvp_deadline) < new Date();

  const save = async (e: FormEvent) => {
    e.preventDefault();
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: f.timezone });
    } catch {
      return void act(async () => { throw new Error(`Unknown timezone “${f.timezone}”`); });
    }
    const ok = await act(() => must(supabase.from('settings').update({
      couple_names: f.couple_names.trim(), timezone: f.timezone.trim(),
      rsvp_deadline: f.deadline ? fromZonedInput(f.deadline, f.timezone) : null,
      rsvp_page_url: f.rsvp_page_url.trim() || null,
      whatsapp_message: f.whatsapp_message.trim() || s.whatsapp_message,
      max_guests: Math.min(20, Math.max(0, Math.floor(Number(f.max_guests) || 0))),
    }).eq('id', true)), 'Settings saved');
    if (ok) await reload();
  };
  const toggleOpen = async () => {
    if (s.rsvp_open && !(await ask('Close RSVPs?', <p>Guests will only be able to view their responses, not change them.</p>, 'Close RSVPs', true))) return;
    if (await act(() => must(supabase.from('settings').update({ rsvp_open: !s.rsvp_open }).eq('id', true)), s.rsvp_open ? 'RSVPs closed' : 'RSVPs open')) await reload();
  };

  return (
    <section className="card stack">
      {dialog}
      <div className="card-head">
        <h2>RSVPs</h2>
        <div className="row">
          <span className={`pill ${s.rsvp_open && !deadlinePassed ? 'pill-on' : 'pill-off'}`}>
            {!s.rsvp_open ? 'Closed' : deadlinePassed ? 'Deadline passed' : 'Open'}
          </span>
          <button className="btn btn-sm" onClick={toggleOpen}>{s.rsvp_open ? 'Close RSVPs' : 'Open RSVPs'}</button>
        </div>
      </div>
      <form className="form-grid" onSubmit={save}>
        <label className="field"><span>Couple names</span><input required value={f.couple_names} onChange={set('couple_names')} /></label>
        <label className="field"><span>RSVP deadline ({f.timezone})</span><input type="datetime-local" value={f.deadline} onChange={set('deadline')} />
          <small className="muted">Guests can’t submit or edit after this. Leave blank for no deadline.</small></label>
        <label className="field"><span>RSVP page URL (used in WhatsApp links)</span><input type="url" placeholder="https://www.yoursite.com/rsvp" value={f.rsvp_page_url} onChange={set('rsvp_page_url')} /></label>
        <label className="field"><span>Venue timezone</span><input required value={f.timezone} onChange={set('timezone')} />
          <small className="muted">IANA name, e.g. America/Mazatlan (Los Cabos).</small></label>
        <label className="field"><span>Guests each family can bring</span>
          <input type="number" min={0} max={20} inputMode="numeric" value={f.max_guests} onChange={set('max_guests')} />
          <small className="muted">Families can add up to this many guests on the RSVP form (0 = no extra guests). You can change it for one family on the Guests page.</small></label>
        <label className="field span-2"><span>WhatsApp reminder message</span>
          <textarea rows={3} value={f.whatsapp_message} onChange={set('whatsapp_message')} />
          <small className="muted">Used by the WhatsApp buttons on the Guests page. <code>{'{{first_names}}'}</code> becomes “Deep” or “Ashish &amp; Nimisha” (or the family name for 3+ people), <code>{'{{couple_names}}'}</code> your names, and <code>{'{{rsvp_link}}'}</code> a link that opens their RSVP directly.</small></label>
        <div className="span-2"><button className="btn btn-primary">Save</button></div>
      </form>
    </section>
  );
}

function Admins({ admins, reload }: { admins: { email: string; created_at: string }[]; reload: () => Promise<void> }) {
  const act = useAction();
  const { ask, dialog } = useConfirm();
  const [email, setEmail] = useState('');
  const add = async (e: FormEvent) => {
    e.preventDefault();
    const addr = email.trim().toLowerCase();
    if (await act(() => must(supabase.from('admins').insert({ email: addr })), `${addr} added`)) {
      setEmail('');
      await reload();
    }
  };
  const remove = async (addr: string) => {
    if (!(await ask(`Remove ${addr}?`, <p>They’ll lose access to this admin site immediately.</p>, 'Remove', true))) return;
    if (await act(() => must(supabase.from('admins').delete().eq('email', addr)), `${addr} removed`)) await reload();
  };
  return (
    <section className="card stack">
      {dialog}
      <h2>Admins</h2>
      <ul className="admin-list">
        {admins.map((a) => (
          <li key={a.email}>
            <span>{a.email}</span>
            <button className="btn btn-sm btn-danger-outline" disabled={admins.length === 1} onClick={() => remove(a.email)}>Remove</button>
          </li>
        ))}
      </ul>
      <form className="row" onSubmit={add}>
        <input type="email" required placeholder="name@example.com" aria-label="New admin email" value={email} onChange={(e) => setEmail(e.target.value)} />
        <button className="btn">Add admin</button>
      </form>
      <p className="muted small">
        Everyone signs in with the one shared admin password. That shared account must stay on this list, or nobody can
        sign in. To change the password: Supabase → Authentication → Users → the shared account → <em>Send password recovery</em>
        (the email arrives in the Gmail inbox it's an alias of).
      </p>
    </section>
  );
}
