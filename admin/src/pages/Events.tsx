import { useState, type FormEvent } from 'react';
import { Badge, LoadState, Modal, useAction, useConfirm, useLoad } from '../components/ui';
import { must, supabase } from '../lib/supabase';
import { fmtDateTime, formatInTz, fromZonedInput, toZonedInput } from '../lib/tz';
import type { EventRow } from '../lib/types';

async function loadEvents() {
  const [events, settings] = await Promise.all([
    must(supabase.from('events').select('*').order('sort_order').order('starts_at')) as Promise<EventRow[]>,
    must(supabase.from('settings').select('timezone').single()) as Promise<{ timezone: string }>,
  ]);
  return { events, tz: settings.timezone };
}

export function Events() {
  const { data, error, reload } = useLoad(loadEvents);
  const act = useAction();
  const { ask, dialog } = useConfirm();
  const [editing, setEditing] = useState<EventRow | 'new' | null>(null);

  if (!data) return <LoadState error={error} onRetry={reload} />;
  const { events, tz } = data;

  // Renumber everything 10, 20, 30… after a move so gaps/duplicates never accumulate.
  const move = async (index: number, dir: -1 | 1) => {
    const list = [...events];
    const j = index + dir;
    if (j < 0 || j >= list.length) return;
    [list[index], list[j]] = [list[j], list[index]];
    const ok = await act(() => Promise.all(list.map((e, i) => (e.sort_order === (i + 1) * 10 ? null
      : must(supabase.from('events').update({ sort_order: (i + 1) * 10 }).eq('id', e.id))))));
    if (ok) await reload();
  };
  const toggle = async (e: EventRow) => {
    if (e.is_active && !(await ask(`Hide ${e.name}?`, <p>Guests won’t see this event or be able to RSVP to it. Existing RSVPs are kept and it’s excluded from dashboard counts. You can turn it back on any time.</p>, 'Hide event'))) return;
    if (await act(() => must(supabase.from('events').update({ is_active: !e.is_active }).eq('id', e.id)), e.is_active ? 'Event hidden' : 'Event active')) await reload();
  };
  const remove = async (e: EventRow) => {
    if (!(await ask(`Delete ${e.name}?`, <p>All invitations to this event will be removed. (If anyone has already responded, you’ll be asked to deactivate it instead.)</p>, 'Delete', true))) return;
    if (await act(() => must(supabase.from('events').delete().eq('id', e.id)), 'Event deleted')) await reload();
  };

  return (
    <div className="stack-lg">
      {dialog}
      <div className="page-head">
        <h1>Events</h1>
        <button className="btn btn-primary" onClick={() => setEditing('new')}>Add event</button>
      </div>
      <p className="muted small">Times are shown and entered in venue time ({tz}). Guests see events in date order; the order here breaks ties and sets the admin column order.</p>
      <div className="card flush table-wrap">
        <table className="table">
          <thead><tr><th>Order</th><th>Event</th><th>When ({tz.split('/').pop()?.replace('_', ' ')})</th><th>Venue · attire</th><th>Status</th><th /></tr></thead>
          <tbody>
            {events.map((e, i) => (
              <tr key={e.id} className={e.is_active ? '' : 'inactive'}>
                <td className="nowrap">
                  <button className="btn-icon" disabled={i === 0} onClick={() => move(i, -1)} aria-label={`Move ${e.name} up`}>↑</button>
                  <button className="btn-icon" disabled={i === events.length - 1} onClick={() => move(i, 1)} aria-label={`Move ${e.name} down`}>↓</button>
                </td>
                <td><strong>{e.name}</strong><div className="muted small"><code>{e.slug}</code></div></td>
                <td>{fmtDateTime(e.starts_at, tz)}{e.ends_at && <> – {formatInTz(e.ends_at, tz, { hour: 'numeric', minute: '2-digit' })}</>}</td>
                <td className="small">{e.venue}{e.attire && <div className="muted">{e.attire}</div>}</td>
                <td><Badge kind={e.is_active ? 'responded' : 'not_invited'}>{e.is_active ? 'Active' : 'Hidden'}</Badge></td>
                <td className="row nowrap">
                  <button className="btn btn-sm" onClick={() => setEditing(e)}>Edit</button>
                  <button className="btn btn-sm" onClick={() => toggle(e)}>{e.is_active ? 'Hide' : 'Show'}</button>
                  <button className="btn-icon danger" onClick={() => remove(e)} aria-label={`Delete ${e.name}`}>🗑</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {editing && (
        <EventEditor event={editing === 'new' ? null : editing} tz={tz} nextOrder={(events.length + 1) * 10}
          onClose={() => setEditing(null)} onSaved={() => { setEditing(null); void reload(); }} />
      )}
    </div>
  );
}

const slugify = (s: string) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

function EventEditor({ event, tz, nextOrder, onClose, onSaved }: { event: EventRow | null; tz: string; nextOrder: number; onClose: () => void; onSaved: () => void }) {
  const act = useAction();
  const [f, setF] = useState({
    name: event?.name ?? '', slug: event?.slug ?? '', starts: toZonedInput(event?.starts_at, tz), ends: toZonedInput(event?.ends_at, tz),
    venue: event?.venue ?? 'Hard Rock Hotel Los Cabos', address: event?.address ?? '', attire: event?.attire ?? '',
    description: event?.description ?? '', image_url: event?.image_url ?? '',
  });
  const [slugTouched, setSlugTouched] = useState(!!event);
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const row = {
      name: f.name.trim(), slug: f.slug, starts_at: fromZonedInput(f.starts, tz), ends_at: f.ends ? fromZonedInput(f.ends, tz) : null,
      venue: f.venue.trim() || null, address: f.address.trim() || null, attire: f.attire.trim() || null,
      description: f.description.trim() || null, image_url: f.image_url.trim() || null,
    };
    const ok = await act(() => must(event
      ? supabase.from('events').update(row).eq('id', event.id)
      : supabase.from('events').insert({ ...row, sort_order: nextOrder })), event ? 'Event saved' : 'Event added');
    if (ok) onSaved();
  };

  return (
    <Modal title={event ? `Edit ${event.name}` : 'Add event'} onClose={onClose}>
      <form className="stack" onSubmit={submit}>
        <div className="grid-2">
          <label className="field"><span>Name</span>
            <input required value={f.name} onChange={(e) => setF({ ...f, name: e.target.value, slug: slugTouched ? f.slug : slugify(e.target.value) })} /></label>
          <label className="field"><span>Slug (used in CSV import)</span>
            <input required pattern="[a-z0-9-]+" value={f.slug} onChange={(e) => { setSlugTouched(true); setF({ ...f, slug: e.target.value }); }} /></label>
          <label className="field"><span>Starts ({tz})</span><input type="datetime-local" required value={f.starts} onChange={set('starts')} /></label>
          <label className="field"><span>Ends (optional)</span><input type="datetime-local" value={f.ends} min={f.starts} onChange={set('ends')} /></label>
          <label className="field"><span>Venue</span><input value={f.venue} onChange={set('venue')} /></label>
          <label className="field"><span>Address</span><input value={f.address} onChange={set('address')} /></label>
          <label className="field span-2"><span>Attire</span><input value={f.attire} onChange={set('attire')} /></label>
          <label className="field span-2"><span>Description</span><textarea rows={3} value={f.description} onChange={set('description')} /></label>
          <label className="field span-2"><span>Image URL (optional)</span><input type="url" value={f.image_url} onChange={set('image_url')} /></label>
        </div>
        <div className="row-end"><button type="button" className="btn" onClick={onClose}>Cancel</button><button className="btn btn-primary">Save</button></div>
      </form>
    </Modal>
  );
}
