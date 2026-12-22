import { useMemo, useState, type FormEvent } from 'react';
import { Badge, CopyButton, LoadState, Modal, useAction, useConfirm, useLoad, useToast } from '../components/ui';
import { csvToObjects, download, toCsv } from '../lib/csv';
import { activeEventIds, guestName, guestStatus, isAttending, partyStatus, STATUS_LABEL } from '../lib/status';
import { errorMessage, must, supabase } from '../lib/supabase';
import { fmtDateTime, relativeTime } from '../lib/tz';
import { contactsVcf, waLink, type WaSettings } from '../lib/whatsapp';
import type { EventRow, GuestList, GuestRow, GuestStatus, ImportResult, PartyRow, QuestionRow, Side, Status } from '../lib/types';

type ListData = GuestList & { wa: WaSettings; maxGuests: number };
const loadList = async (): Promise<ListData> => {
  const [list, st] = await Promise.all([
    must(supabase.rpc('admin_guest_list')) as Promise<GuestList>,
    must(supabase.from('settings').select('couple_names, rsvp_page_url, whatsapp_message, max_guests').single()) as Promise<WaSettings & { max_guests: number }>,
  ]);
  const { max_guests, ...wa } = st;
  return { ...list, wa, maxGuests: max_guests };
};
const fold = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

type StatusFilter = 'all' | 'responded' | 'partial' | 'pending' | 'waiting';
type Sort = 'label' | 'status' | 'activity' | 'attending';

export function Guests() {
  const { data, error, reload } = useLoad(loadList);
  const [q, setQ] = useState('');
  const [side, setSide] = useState<'' | Side>('');
  const [tag, setTag] = useState('');
  const [status, setStatus] = useState<StatusFilter>('all');
  const [eventId, setEventId] = useState('');
  const [sort, setSort] = useState<Sort>('label');
  const [view, setView] = useState<'all' | 'followup'>('all');
  const [open, setOpen] = useState<string | null>(null);
  const [modal, setModal] = useState<'add' | 'import' | null>(null);

  const active = useMemo(() => activeEventIds(data?.events ?? []), [data]);
  const allTags = useMemo(() => [...new Set((data?.parties ?? []).flatMap((p) => p.tags))].sort(), [data]);

  const rows = useMemo(() => {
    if (!data) return [];
    const needle = fold(q.trim());
    const order: Record<GuestStatus, number> = { pending: 0, partial: 1, responded: 2, not_invited: 3 };
    return data.parties
      .map((p) => ({ p, st: partyStatus(p, active), attending: p.guests.filter((g) => isAttending(g, active)).length }))
      .filter(({ p, st }) => {
        if (view === 'followup' && st !== 'pending' && st !== 'partial') return false;
        if (side && p.side !== side) return false;
        if (tag && !p.tags.includes(tag)) return false;
        if (status === 'waiting' ? st !== 'pending' && st !== 'partial' : status !== 'all' && st !== status) return false;
        if (eventId && !p.guests.some((g) => g.invitations.some((i) => i.event_id === eventId))) return false;
        if (needle) {
          const hay = fold([p.label, p.external_key, ...p.tags, ...p.guests.flatMap((g) => [g.first_name, g.last_name, g.phone])].filter(Boolean).join(' '));
          if (!hay.includes(needle)) return false;
        }
        return true;
      })
      .sort((a, b) =>
        sort === 'status' ? order[a.st] - order[b.st] || a.p.label.localeCompare(b.p.label)
        : sort === 'activity' ? (b.p.last_activity ?? '').localeCompare(a.p.last_activity ?? '')
        : sort === 'attending' ? b.attending - a.attending
        : a.p.label.localeCompare(b.p.label));
  }, [data, q, side, tag, status, eventId, sort, view, active]);

  if (!data) return <LoadState error={error} onRetry={reload} />;
  const guestCount = rows.reduce((n, r) => n + r.p.guests.length, 0);

  return (
    <div className="stack-lg">
      <div className="page-head">
        <h1>Guests</h1>
        <div className="row">
          <button className="btn" onClick={() => setModal('import')}>Import CSV</button>
          <button className="btn" onClick={() => exportCsv(data)}>Export CSV</button>
          <button className="btn" onClick={() => {
            const { vcf, count } = contactsVcf(data.parties);
            if (count) download('wedding-guests.vcf', vcf, 'text/vcard;charset=utf-8');
          }} title="Save everyone’s number to your phone, then make a WhatsApp broadcast list">Phone contacts (.vcf)</button>
          <button className="btn btn-primary" onClick={() => setModal('add')}>Add family</button>
        </div>
      </div>

      <div className="tabs" role="tablist">
        <button role="tab" aria-selected={view === 'all'} onClick={() => setView('all')}>All families</button>
        <button role="tab" aria-selected={view === 'followup'} onClick={() => setView('followup')}>Follow-up (not responded)</button>
      </div>

      <div className="filters">
        <input type="search" placeholder="Search names, phones, tags…" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search" />
        <select value={side} onChange={(e) => setSide(e.target.value as Side | '')} aria-label="Side">
          <option value="">Any side</option><option value="bride">Bride</option><option value="groom">Groom</option><option value="both">Both</option>
        </select>
        <select value={tag} onChange={(e) => setTag(e.target.value)} aria-label="Tag">
          <option value="">Any tag</option>{allTags.map((t) => <option key={t}>{t}</option>)}
        </select>
        {view === 'all' && (
          <select value={status} onChange={(e) => setStatus(e.target.value as StatusFilter)} aria-label="Status">
            <option value="all">Any status</option><option value="responded">Responded</option><option value="partial">Partial</option>
            <option value="pending">Pending</option><option value="waiting">Not fully responded</option>
          </select>
        )}
        <select value={eventId} onChange={(e) => setEventId(e.target.value)} aria-label="Invited to">
          <option value="">Invited to any event</option>{data.events.map((e) => <option key={e.id} value={e.id}>Invited to {e.name}</option>)}
        </select>
        <select value={sort} onChange={(e) => setSort(e.target.value as Sort)} aria-label="Sort">
          <option value="label">Sort: name</option><option value="status">Sort: status</option>
          <option value="activity">Sort: recent activity</option><option value="attending">Sort: # attending</option>
        </select>
      </div>
      <p className="muted small">{rows.length} {rows.length === 1 ? 'family' : 'families'} · {guestCount} guests</p>

      {view === 'followup' ? (
        <FollowUp parties={rows.map((r) => r.p)} statuses={new Map(rows.map((r) => [r.p.id, r.st]))} wa={data.wa} />
      ) : (
        <div className="table-wrap card flush">
          <table className="table parties">
            <thead>
              <tr><th aria-label="Expand" /><th>Family</th><th className="hide-sm">Side</th><th className="num hide-sm">Guests</th><th>Status</th><th className="num hide-sm">Attending</th><th className="hide-sm">Last activity</th></tr>
            </thead>
            <tbody>
              {rows.map(({ p, st, attending }) => (
                <PartyRowView key={p.id} party={p} status={st} attending={attending} open={open === p.id}
                  onToggle={() => setOpen(open === p.id ? null : p.id)} data={data} reload={reload} />
              ))}
              {rows.length === 0 && <tr><td colSpan={7} className="muted center">No families match.</td></tr>}
            </tbody>
          </table>
        </div>
      )}

      {modal === 'add' && <AddParty onClose={() => setModal(null)} onAdded={(id) => { setModal(null); setOpen(id); void reload(); }} events={data.events} />}
      {modal === 'import' && <ImportModal events={data.events} onClose={() => setModal(null)} onDone={() => { setModal(null); void reload(); }} />}
    </div>
  );
}

function PartyRowView({ party: p, status, attending, open, onToggle, data, reload }: {
  party: PartyRow; status: GuestStatus; attending: number; open: boolean; onToggle: () => void; data: ListData; reload: () => Promise<void>;
}) {
  return (
    <>
      <tr className={open ? 'row-open' : ''}>
        <td><button className="btn-icon" onClick={onToggle} aria-expanded={open} aria-label={`${open ? 'Collapse' : 'Expand'} ${p.label}`}>{open ? '▾' : '▸'}</button></td>
        <td>
          <button className="link strong" onClick={onToggle}>{p.label}</button>
          <div className="show-sm muted small">
            <span className="cap">{p.side}</span> · {p.guests.length} {p.guests.length === 1 ? 'guest' : 'guests'}
            {attending > 0 && <> · {attending} attending</>}
          </div>
          <div className="tags">{p.tags.map((t) => <span key={t} className="tag">{t}</span>)}</div>
        </td>
        <td className="cap hide-sm">{p.side}</td>
        <td className="num hide-sm">{p.guests.length}</td>
        <td><Badge kind={status}>{STATUS_LABEL[status]}</Badge></td>
        <td className="num hide-sm">{attending}</td>
        <td className="muted small hide-sm">{p.last_activity ? relativeTime(p.last_activity) : '—'}</td>
      </tr>
      {open && (
        <tr className="detail-row">
          <td colSpan={7}><PartyDetail party={p} data={data} reload={reload} /></td>
        </tr>
      )}
    </>
  );
}

// ---- family detail ---------------------------------------------------------------

function PartyDetail({ party: p, data, reload }: { party: PartyRow; data: ListData; reload: () => Promise<void> }) {
  const act = useAction();
  const { ask, dialog } = useConfirm();
  const maxStr = p.max_guests === null ? '' : String(p.max_guests);
  const [form, setForm] = useState({ side: p.side, tags: p.tags.join(', '), notes: p.notes ?? '', max: maxStr });
  const dirty = form.side !== p.side || form.tags !== p.tags.join(', ') || form.notes !== (p.notes ?? '') || form.max !== maxStr;
  const added = p.guests.filter((g) => g.is_plus_one).length;

  const saveParty = async (e: FormEvent) => {
    e.preventDefault();
    const ok = await act(() => must(supabase.from('parties').update({
      side: form.side,
      tags: form.tags.split(',').map((t) => t.trim()).filter(Boolean),
      notes: form.notes.trim() || null,
      max_guests: form.max.trim() === '' ? null : Math.min(20, Math.max(0, Math.floor(Number(form.max) || 0))),
    }).eq('id', p.id)), 'Saved');
    if (ok) await reload();
  };

  const deleteParty = async () => {
    const responded = p.guests.some((g) => g.invitations.some((i) => i.status));
    if (!(await ask(`Delete ${p.label}?`, <p>This deletes {p.guests.length} guests{responded ? ', their RSVPs and answers' : ''}. This can’t be undone.</p>, 'Delete family', true))) return;
    if (await act(() => must(supabase.from('parties').delete().eq('id', p.id)), 'Family deleted')) await reload();
  };

  // Add a person by name (defaults to the family's surname).
  const surname = commonSurname(p.guests);
  const [nf, setNf] = useState<{ first: string; last: string | null }>({ first: '', last: null });   // null = family surname
  const addGuest = async (e: FormEvent) => {
    e.preventDefault();
    const sort = Math.max(0, ...p.guests.map((g) => g.sort_order)) + 10;
    const ok = await act(async () => {
      const g = await must(supabase.from('guests').insert({ party_id: p.id, first_name: nf.first.trim(), last_name: (nf.last ?? surname).trim() || null, sort_order: sort }).select('id').single()) as { id: string };
      // Invite them to whatever the family is already invited to.
      const evs = [...new Set(p.guests.filter((x) => !x.is_plus_one).flatMap((x) => x.invitations.map((i) => i.event_id)))];
      if (evs.length) await must(supabase.from('invitations').upsert(evs.map((event_id) => ({ guest_id: g.id, event_id })), { onConflict: 'guest_id,event_id', ignoreDuplicates: true }));
    }, `${nf.first.trim()} added`);
    if (ok) { setNf({ first: '', last: null }); await reload(); }
  };

  return (
    <div className="party-detail stack">
      {dialog}
      <p className="muted small">The family name (“{p.label}”) is set automatically from the guests below.</p>
      <form className="party-form" onSubmit={saveParty}>
        <label className="field"><span>Side</span>
          <select value={form.side} onChange={(e) => setForm({ ...form, side: e.target.value as Side })}>
            <option value="bride">Bride</option><option value="groom">Groom</option><option value="both">Both</option>
          </select>
        </label>
        <label className="field"><span>Tags (comma separated)</span><input value={form.tags} onChange={(e) => setForm({ ...form, tags: e.target.value })} /></label>
        <label className="field"><span>Guests they can bring</span>
          <input type="number" min={0} max={20} inputMode="numeric" placeholder={`Default (${data.maxGuests})`} value={form.max} onChange={(e) => setForm({ ...form, max: e.target.value })} />
          <small className="muted">Leave blank to use the default from Settings. {added > 0 && `They’ve added ${added} so far.`}</small></label>
        <label className="field span-2"><span>Notes (admins only)</span><textarea rows={2} value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} /></label>
        <div className="row span-2">
          <button className="btn btn-primary btn-sm" disabled={!dirty}>Save details</button>
          <WaButton party={p} wa={data.wa} />
          <button type="button" className="btn btn-sm btn-danger-outline" onClick={deleteParty}>Delete family</button>
          <span className="muted small">{p.external_key && <>Import key: <code>{p.external_key}</code> · </>}Created {fmtDateTime(p.created_at, 'UTC')} UTC</span>
        </div>
      </form>

      <h3>Guests</h3>
      <div className="table-wrap">
        <table className="table compact">
          <thead><tr><th>First</th><th>Last</th><th>Phone</th><th>Child</th><th>+1</th><th /></tr></thead>
          <tbody>
            {p.guests.map((g) => <GuestEditor key={g.id + g.first_name + g.last_name + g.phone} guest={g} party={p} reload={reload} />)}
          </tbody>
        </table>
      </div>
      <form className="add-person" onSubmit={addGuest}>
        <label className="field"><span>First name</span><input required value={nf.first} onChange={(e) => setNf({ ...nf, first: e.target.value })} /></label>
        <label className="field"><span>Last name</span><input value={nf.last ?? surname} onChange={(e) => setNf({ ...nf, last: e.target.value })} /></label>
        <button className="btn btn-sm">+ Add person</button>
      </form>

      <h3>Invitations & RSVPs</h3>
      <InvitationGrid party={p} events={data.events} reload={reload} />

      <PartyAnswers party={p} questions={data.questions} events={data.events} />
    </div>
  );
}

function GuestEditor({ guest: g, party, reload }: { guest: GuestRow; party: PartyRow; reload: () => Promise<void> }) {
  const act = useAction();
  const { ask, dialog } = useConfirm();
  const init = { first_name: g.first_name ?? '', last_name: g.last_name ?? '', phone: g.phone ?? '' };
  const [f, setF] = useState(init);
  const dirty = (Object.keys(init) as (keyof typeof init)[]).some((k) => f[k] !== init[k]);
  const hasPlusOne = party.guests.some((x) => x.plus_one_of === g.id);

  const save = async () => {
    if (!g.is_plus_one && !f.first_name.trim()) return act(async () => { throw new Error('First name is required'); });
    const ok = await act(() => must(supabase.from('guests').update({
      first_name: f.first_name.trim() || null, last_name: f.last_name.trim() || null,
      phone: f.phone.trim() || null,
    }).eq('id', g.id)), 'Guest saved');
    if (ok) await reload();
  };
  const toggle = async (field: 'is_child' | 'plus_one_allowed', value: boolean) => {
    if (await act(() => must(supabase.from('guests').update({ [field]: value }).eq('id', g.id)))) await reload();
  };
  const addPlusOne = async () => {
    await act(async () => {
      const created = await must(supabase.from('guests').insert({
        party_id: party.id, is_plus_one: true, plus_one_of: g.id, sort_order: g.sort_order + 1,
      }).select('id').single()) as { id: string };
      // Invite the plus-one to everything their host is invited to.
      if (g.invitations.length) {
        await must(supabase.from('invitations').insert(g.invitations.map((i) => ({ guest_id: created.id, event_id: i.event_id }))));
      }
      if (!g.plus_one_allowed) await must(supabase.from('guests').update({ plus_one_allowed: true }).eq('id', g.id));
    }, 'Plus-one added');
    await reload();
  };
  const remove = async () => {
    const name = guestName(g, party);
    const responded = g.invitations.some((i) => i.status);
    if (!(await ask(`Remove ${name}?`, <p>{responded ? 'Their RSVPs and answers will be deleted too. ' : ''}This can’t be undone.</p>, 'Remove guest', true))) return;
    if (await act(() => must(supabase.from('guests').delete().eq('id', g.id)), 'Guest removed')) await reload();
  };

  const input = (k: keyof typeof f, label: string, type = 'text') => (
    <input aria-label={`${label} for ${guestName(g, party)}`} type={type} value={f[k]} placeholder={g.is_plus_one && k === 'first_name' ? guestName(g, party) : ''}
      onChange={(e) => setF({ ...f, [k]: e.target.value })} onKeyDown={(e) => e.key === 'Enter' && dirty && void save()} />
  );

  return (
    <tr>
      {dialog}
      <td>{input('first_name', 'First name')}{g.is_plus_one && <div className="muted small">plus-one</div>}</td>
      <td>{input('last_name', 'Last name')}</td>
      <td>{input('phone', 'Phone', 'tel')}</td>
      <td><input type="checkbox" aria-label="Child" checked={g.is_child} onChange={(e) => toggle('is_child', e.target.checked)} /></td>
      <td>
        {!g.is_plus_one && (hasPlusOne ? <span className="muted small">has +1</span>
          : <button className="btn btn-sm" onClick={addPlusOne} title="Add a plus-one (guest names them when they RSVP)">Add +1</button>)}
      </td>
      <td className="row nowrap">
        {dirty && <button className="btn btn-sm btn-primary" onClick={save}>Save</button>}
        <button className="btn-icon danger" onClick={remove} aria-label={`Remove ${guestName(g, party)}`}>🗑</button>
      </td>
    </tr>
  );
}

/** guests × events: invite checkbox + admin RSVP override (logged as admin_edit). */
function InvitationGrid({ party: p, events, reload }: { party: PartyRow; events: EventRow[]; reload: () => Promise<void> }) {
  const act = useAction();
  const { ask, dialog } = useConfirm();
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<unknown>, msg?: string) => {
    setBusy(true);
    if (await act(fn, msg)) await reload();
    setBusy(false);
  };

  const setInvited = async (g: GuestRow, ev: EventRow, invited: boolean) => {
    const inv = g.invitations.find((i) => i.event_id === ev.id);
    if (!invited && inv?.status && !(await ask('Remove invitation?', <p>{guestName(g, p)} already responded “{inv.status}” to {ev.name}. Removing the invitation deletes that response.</p>, 'Remove', true))) return;
    await run(() => invited
      ? must(supabase.from('invitations').insert({ guest_id: g.id, event_id: ev.id }))
      : must(supabase.from('invitations').delete().eq('id', inv!.id)));
  };
  const setStatus = (invId: string, status: Status | '') => run(() => status
    ? must(supabase.from('responses').upsert({ invitation_id: invId, status, source: 'admin' }, { onConflict: 'invitation_id' }))
    : must(supabase.from('responses').delete().eq('invitation_id', invId)), 'RSVP updated');
  const inviteAll = (ev: EventRow) => run(() => must(supabase.from('invitations').upsert(
    p.guests.map((g) => ({ guest_id: g.id, event_id: ev.id })), { onConflict: 'guest_id,event_id', ignoreDuplicates: true })), `Whole party invited to ${ev.name}`);

  return (
    <div className="table-wrap">
      {dialog}
      <table className="table compact grid" aria-busy={busy}>
        <thead>
          <tr>
            <th>Guest</th>
            {events.map((ev) => (
              <th key={ev.id} className={ev.is_active ? '' : 'inactive'}>
                <div>{ev.name}{!ev.is_active && ' (inactive)'}</div>
                <button className="link small" disabled={busy || p.guests.every((g) => g.invitations.some((i) => i.event_id === ev.id))} onClick={() => inviteAll(ev)}>invite all</button>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {p.guests.map((g) => (
            <tr key={g.id}>
              <th scope="row">{guestName(g, p)}{g.is_child && <span className="muted small"> (child)</span>}</th>
              {events.map((ev) => {
                const inv = g.invitations.find((i) => i.event_id === ev.id);
                return (
                  <td key={ev.id} className={`cell ${inv?.status ?? (inv ? 'pending' : '')}`}>
                    <label className="sr-label">
                      <input type="checkbox" checked={!!inv} disabled={busy} onChange={(e) => setInvited(g, ev, e.target.checked)}
                        aria-label={`${guestName(g, p)} invited to ${ev.name}`} />
                    </label>
                    {inv && (
                      <select value={inv.status ?? ''} disabled={busy} onChange={(e) => setStatus(inv.id, e.target.value as Status | '')}
                        aria-label={`${guestName(g, p)} RSVP for ${ev.name}`} title={inv.source === 'admin' ? 'Set by an admin' : undefined}>
                        <option value="">Pending</option><option value="attending">Attending</option><option value="declined">Declined</option>
                      </select>
                    )}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function formatValue(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'boolean') return v ? 'Yes' : 'No';
  if (Array.isArray(v)) return v.join('; ');
  return String(v);
}

function PartyAnswers({ party: p, questions, events }: { party: PartyRow; questions: QuestionRow[]; events: EventRow[] }) {
  if (!p.answers.length) return <p className="muted small">No answers to questions yet.</p>;
  const qs = new Map(questions.map((q) => [q.id, q]));
  return (
    <div>
      <h3>Answers</h3>
      <ul className="answers-list">
        {p.answers
          .map((a) => ({ a, q: qs.get(a.question_id) }))
          .sort((x, y) => (x.q?.sort_order ?? 0) - (y.q?.sort_order ?? 0))
          .map(({ a, q }, i) => {
            const g = p.guests.find((x) => x.id === a.guest_id);
            const ev = events.find((e) => e.id === a.event_id);
            return (
              <li key={i}>
                <span className="muted">{q?.label ?? 'Deleted question'}{g && ` · ${guestName(g, p)}`}{ev && ` · ${ev.name}`}:</span> {formatValue(a.value)}
              </li>
            );
          })}
      </ul>
    </div>
  );
}

// ---- follow-up ----------------------------------------------------------------------

function FollowUp({ parties, statuses, wa }: { parties: PartyRow[]; statuses: Map<string, GuestStatus>; wa: WaSettings }) {
  const phones = (p: PartyRow) => [...new Set(p.guests.map((g) => g.phone).filter((x): x is string => !!x))];
  const allPhones = [...new Set(parties.flatMap(phones))];
  const noPhone = parties.filter((p) => !phones(p).length);
  return (
    <div className="stack">
      <p className="muted small">Tap <strong>WhatsApp</strong> to open a chat with the reminder already written, then press send. Change the message in Settings.</p>
      <div className="row">
        <CopyButton text={allPhones.join('\n')} label={`Copy ${allPhones.length} phone numbers`} />
        <button className="btn btn-sm" onClick={() => download('follow-up.csv', toCsv(['Family', 'Status', 'Guests', 'Phones'],
          parties.map((p) => [p.label, statuses.get(p.id), p.guests.map((g) => guestName(g, p)).join('; '), phones(p).join('; ')])))}>
          Export CSV
        </button>
        {noPhone.length > 0 && <span className="muted small">{noPhone.length} with no phone</span>}
      </div>
      <div className="table-wrap card flush">
        <table className="table">
          <thead><tr><th>Family</th><th>Status</th><th>Phones</th><th /></tr></thead>
          <tbody>
            {parties.map((p) => {
              const c = phones(p);
              const st = statuses.get(p.id)!;
              return (
                <tr key={p.id}>
                  <td><strong>{p.label}</strong><div className="muted small">{p.guests.map((g) => guestName(g, p)).join(', ')}</div></td>
                  <td><Badge kind={st}>{STATUS_LABEL[st]}</Badge></td>
                  <td>{c.length ? c.map((x) => <div key={x}><a href={`tel:${x}`}>{x}</a></div>) : <span className="muted">none</span>}</td>
                  <td className="row nowrap">
                    <WaButton party={p} wa={wa} />
                    {c.length > 0 && <CopyButton text={c.join(', ')} />}
                  </td>
                </tr>
              );
            })}
            {parties.length === 0 && <tr><td colSpan={4} className="muted center">Everyone has responded 🎉</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// ---- add party ----------------------------------------------------------------------

function commonSurname(guests: { last_name: string | null; is_plus_one: boolean }[]): string {
  const counts = new Map<string, number>();
  for (const g of guests) if (!g.is_plus_one && g.last_name?.trim()) counts.set(g.last_name.trim(), (counts.get(g.last_name.trim()) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? '';
}

/** The name the family will get (mirrors private.family_name in the DB). */
export function familyName(people: { first: string; last: string }[]): string {
  const ps = people.map((p) => ({ f: p.first.trim(), l: p.last.trim() })).filter((p) => p.f);
  if (ps.length === 0) return '';
  if (ps.length === 1) return `${ps[0].f} ${ps[0].l}`.trim();
  if (ps.length === 2) return ps[0].l === ps[1].l ? `${ps[0].f} & ${ps[1].f} ${ps[0].l}`.trim() : `${ps[0].f} ${ps[0].l}`.trim() + ' & ' + `${ps[1].f} ${ps[1].l}`.trim();
  const top = commonSurname(ps.map((p) => ({ last_name: p.l, is_plus_one: false })));
  return top ? `${top} Family` : ps.map((p) => p.f).join(', ');
}

function AddParty({ onClose, onAdded, events }: { onClose: () => void; onAdded: (id: string) => void; events: EventRow[] }) {
  const act = useAction();
  const [side, setSide] = useState<Side>('both');
  const [people, setPeople] = useState([{ first: '', last: '' }]);
  const [invite, setInvite] = useState<Set<string>>(new Set(events.filter((e) => e.is_active).map((e) => e.id)));
  const setPerson = (i: number, k: 'first' | 'last', v: string) => setPeople(people.map((p, j) => {
    if (j === i) return { ...p, [k]: v };
    // Typing the first person's surname fills it in for others who haven't got one yet.
    if (i === 0 && k === 'last' && (p.last === '' || p.last === people[0].last)) return { ...p, last: v };
    return p;
  }));
  const named = people.filter((p) => p.first.trim());
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    let id = '';
    const ok = await act(async () => {
      const party = await must(supabase.from('parties').insert({ label: familyName(named), side }).select('id').single()) as { id: string };
      id = party.id;
      const guests = await must(supabase.from('guests').insert(named.map((p, i) => ({
        party_id: id, first_name: p.first.trim(), last_name: p.last.trim() || null, sort_order: (i + 1) * 10,
      }))).select('id')) as { id: string }[];
      if (invite.size) {
        await must(supabase.from('invitations').upsert(guests.flatMap((g) => [...invite].map((event_id) => ({ guest_id: g.id, event_id }))),
          { onConflict: 'guest_id,event_id', ignoreDuplicates: true }));
      }
    }, `${familyName(named)} added`);
    if (ok) onAdded(id);
  };
  return (
    <Modal title="Add family" onClose={onClose}>
      <form className="stack" onSubmit={submit}>
        <fieldset className="field"><legend>Who’s in this family?</legend>
          <div className="stack-sm">
            {people.map((p, i) => (
              <div className="person-row" key={i}>
                <input required={i === 0} aria-label={`Person ${i + 1} first name`} placeholder="First name" value={p.first} onChange={(e) => setPerson(i, 'first', e.target.value)} />
                <input aria-label={`Person ${i + 1} last name`} placeholder="Last name" value={p.last} onChange={(e) => setPerson(i, 'last', e.target.value)} />
                {people.length > 1
                  ? <button type="button" className="btn-icon danger" aria-label={`Remove person ${i + 1}`} onClick={() => setPeople(people.filter((_, j) => j !== i))}>✕</button>
                  : <span aria-hidden="true" />}
              </div>
            ))}
          </div>
          <div><button type="button" className="btn btn-sm" onClick={() => setPeople([...people, { first: '', last: people[0].last }])}>+ Add another person</button></div>
        </fieldset>
        {named.length > 0 && <p className="muted small">Will appear as <strong>{familyName(named)}</strong>. They can also bring one guest.</p>}
        <label className="field"><span>Side</span>
          <select value={side} onChange={(e) => setSide(e.target.value as Side)}><option value="bride">Bride</option><option value="groom">Groom</option><option value="both">Both</option></select>
        </label>
        <fieldset className="field"><legend>Invite to</legend>
          <div className="checks">
            {events.map((ev) => (
              <label key={ev.id}><input type="checkbox" checked={invite.has(ev.id)} onChange={(e) => {
                const s = new Set(invite); if (e.target.checked) s.add(ev.id); else s.delete(ev.id); setInvite(s);
              }} /> {ev.name}</label>
            ))}
          </div>
        </fieldset>
        <div className="row-end"><button type="button" className="btn" onClick={onClose}>Cancel</button><button className="btn btn-primary">Add family</button></div>
      </form>
    </Modal>
  );
}

// ---- CSV import / export -------------------------------------------------------------

const TEMPLATE_HEADER = ['Family', 'Side', 'First name', 'Last name', 'Phone', 'Events'];

function templateCsv(events: EventRow[]) {
  const slugs = events.filter((e) => e.is_active).map((e) => e.slug);
  const some = slugs.slice(-2).join(';');
  return toCsv(TEMPLATE_HEADER, [
    ['Example', 'bride', 'Asha', 'Example', '+1 555 0100', ''],
    ['Example', '', 'Kiran', 'Example', '', ''],
    ['Sample', 'groom', 'Sam', 'Sample', '+44 20 7946 0000', some],
  ]);
}

/** Side can go on any row of a family: copy it to the family's other rows. */
function fillSide(rows: Record<string, string>[]) {
  const group = (r: Record<string, string>) => (r.party_key || r.family || '').trim().toLowerCase().replace(/\s+/g, ' ');
  const side = new Map<string, string>();
  for (const r of rows) if (r.side?.trim() && !side.has(group(r))) side.set(group(r), r.side.trim());
  for (const r of rows) if (!r.side?.trim() && side.has(group(r))) r.side = side.get(group(r))!;
}

function ImportModal({ events, onClose, onDone }: { events: EventRow[]; onClose: () => void; onDone: () => void }) {
  const [rows, setRows] = useState<Record<string, string>[] | null>(null);
  const [lines, setLines] = useState<number[]>([]); // spreadsheet row number of each row
  const [skipped, setSkipped] = useState(0);
  const [fileName, setFileName] = useState('');
  const [result, setResult] = useState<ImportResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const toast = useToast();

  const run = async (data: Record<string, string>[], dryRun: boolean) => {
    setBusy(true);
    setErr(null);
    try {
      const res = await must(supabase.rpc('admin_import', { rows: data, dry_run: dryRun })) as ImportResult;
      setResult(res);
      return res;
    } catch (e) {
      setErr(errorMessage(e));
      return null;
    } finally {
      setBusy(false);
    }
  };

  const onFile = async (file: File | undefined) => {
    if (!file) return;
    setFileName(file.name);
    setResult(null);
    let parsed = csvToObjects(await file.text());
    if (!parsed.length) return setErr('That file has no rows.');
    // Plus-one rows (e.g. from an Export CSV) have no name; plus-ones are made automatically.
    const keep = parsed.map((r, i) => ({ r, line: i + 2 })).filter(({ r }) => !/^(y|yes|true|1)$/i.test(r.is_plus_one ?? ''));
    setSkipped(parsed.length - keep.length);
    setLines(keep.map((k) => k.line));
    parsed = keep.map((k) => k.r);
    if (!parsed.length) return setErr('That file has no guest rows.');
    const cols = Object.keys(parsed[0]);
    const missing = [
      !['family', 'party_key', 'party_label'].some((c) => cols.includes(c)) && 'Family',
      !cols.includes('first_name') && 'First name',
    ].filter(Boolean);
    if (missing.length) return setErr(`Missing column(s): ${missing.join(', ')}. Start from the template.`);
    fillSide(parsed);
    setRows(parsed);
    await run(parsed, true);
  };

  const commit = async () => {
    const res = await run(rows!, false);
    if (res?.applied) {
      toast(`Imported ${res.rows} rows`);
      onDone();
    }
  };

  const ok = result && result.errors.length === 0;
  return (
    <Modal title="Import guests from CSV" onClose={onClose} wide>
      <div className="stack">
        <p>One row per guest, with 6 columns: <strong>Family, Side, First name, Last name, Phone, Events</strong>. Only Family and First name are required.</p>
        <ul className="small muted">
          <li><strong>Family</strong>: type the same word on every row of one family (e.g. <code>Mistry</code>). It only groups people; the name guests see is made from their names automatically.</li>
          <li><strong>Side</strong>: <code>bride</code>, <code>groom</code> or <code>both</code>. Once per family is enough (any row); blank means both.</li>
          <li><strong>Phone</strong>: with the country code, e.g. <code>+1 555 123 4567</code>.</li>
          <li><strong>Events</strong>: leave blank to invite to every event, or list codes separated by <code>;</code> ({events.map((e) => e.slug).join(', ')}).</li>
          <li>Uploading again updates people already on the list (matched by name) instead of adding them twice. Nobody is deleted.</li>
        </ul>
        <div className="row">
          <button className="btn btn-sm" onClick={() => download('guest-import-template.csv', templateCsv(events))}>Download template</button>
          <label className="btn btn-sm btn-primary file-btn">
            Choose CSV…
            <input type="file" accept=".csv,text/csv" onChange={(e) => onFile(e.target.files?.[0])} />
          </label>
          {fileName && <span className="muted small">{fileName}{rows && ` · ${rows.length} rows`}{skipped > 0 && ` (${skipped} plus-one rows skipped)`}</span>}
        </div>
        {err && <p className="error" role="alert">{err}</p>}
        {busy && <div className="loading"><span className="spinner" /> Checking…</div>}
        {rows && result && !busy && (
          <>
            <div className={`card ${ok ? 'ok-card' : 'error-card'}`} role="status">
              <strong>{result.applied ? 'Imported:' : ok ? 'Preview: nothing has been saved yet.' : `${result.errors.length} problem(s). Nothing will be imported until they’re fixed.`}</strong>
              <ul className="summary-list">
                <li>{result.parties_created} new parties, {result.parties_updated} updated</li>
                <li>{result.guests_created} new guests, {result.guests_updated} updated, {result.plus_ones_created} plus-ones added</li>
                <li>{result.invitations_added} invitations added, {result.invitations_removed} removed</li>
              </ul>
            </div>
            {result.errors.length > 0 && <Issues title="Errors" items={result.errors} lines={lines} />}
            {result.warnings.length > 0 && <Issues title="Warnings" items={result.warnings} lines={lines} />}
            <details>
              <summary>Preview first rows</summary>
              <div className="table-wrap">
                <table className="table compact">
                  <thead><tr><th>Row</th>{Object.keys(rows[0]).map((h) => <th key={h}>{h}</th>)}</tr></thead>
                  <tbody>{rows.slice(0, 10).map((r, i) => <tr key={i}><td>{lines[i] ?? i + 2}</td>{Object.keys(rows[0]).map((h) => <td key={h}>{r[h]}</td>)}</tr>)}</tbody>
                </table>
              </div>
            </details>
          </>
        )}
        <div className="row-end">
          <button className="btn" onClick={onClose}>Close</button>
          <button className="btn btn-primary" disabled={!ok || busy || !rows} onClick={commit}>Import {rows?.length ?? ''} rows</button>
        </div>
      </div>
    </Modal>
  );
}

function Issues({ title, items, lines }: { title: string; items: { row: number; message: string }[]; lines: number[] }) {
  return (
    <div>
      <h3>{title}</h3>
      <ul className="issues">{items.slice(0, 50).map((x, i) => <li key={i}>Row {lines[x.row - 1] ?? x.row + 1}: {x.message}</li>)}</ul>
      {items.length > 50 && <p className="muted small">…and {items.length - 50} more</p>}
    </div>
  );
}

/** Full export: one row per guest, a column per event and per question (× event). */
function exportCsv(data: GuestList) {
  const active = activeEventIds(data.events);
  const qCols: { q: QuestionRow; ev: EventRow | null; title: string }[] = [];
  for (const q of data.questions) {
    if (q.scope === 'guest_event') {
      for (const ev of data.events.filter((e) => !q.event_id || e.id === q.event_id)) qCols.push({ q, ev, title: `${q.label} (${ev.name})` });
    } else qCols.push({ q, ev: null, title: q.label });
  }
  const header = ['party_key', 'party_label', 'side', 'tags', 'notes', 'guest_key', 'first_name', 'last_name', 'phone',
    'is_child', 'is_plus_one', 'plus_one_of', 'status', 'events', ...data.events.map((e) => `RSVP: ${e.name}`), ...qCols.map((c) => c.title)];
  const rows = data.parties.flatMap((p) => p.guests.map((g) => {
    const host = p.guests.find((x) => x.id === g.plus_one_of);
    const answer = (qid: string, gid: string | null, eid: string | null) =>
      formatValue(p.answers.find((a) => a.question_id === qid && a.guest_id === gid && a.event_id === eid)?.value);
    return [
      p.external_key ?? '', p.label, p.side, p.tags.join(';'), p.notes ?? '', g.external_key ?? '',
      g.first_name ?? '', g.last_name ?? '', g.phone ?? '', g.is_child ? 'yes' : 'no', g.is_plus_one ? 'yes' : 'no',
      host ? guestName(host, p) : '', guestStatus(g, active),
      data.events.filter((e) => g.invitations.some((i) => i.event_id === e.id)).map((e) => e.slug).join(';'),
      ...data.events.map((e) => {
        const inv = g.invitations.find((i) => i.event_id === e.id);
        return inv ? inv.status ?? 'pending' : '';
      }),
      ...qCols.map(({ q, ev }) => answer(q.id, q.scope === 'party' ? null : g.id, ev?.id ?? null)),
    ];
  }));
  download(`guests-${new Date().toISOString().slice(0, 10)}.csv`, toCsv(header, rows));
}

function WaButton({ party, wa }: { party: PartyRow; wa: WaSettings }) {
  const href = waLink(party, wa);
  if (!href) return <span className="muted small">No phone</span>;
  return <a className="btn btn-sm btn-wa" href={href} target="_blank" rel="noopener noreferrer" aria-label={`WhatsApp ${party.label}`}>WhatsApp</a>;
}
