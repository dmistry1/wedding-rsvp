import { useEffect, useRef, useState, type FormEvent } from 'react';
// The preview uses the widget's own renderer + CSS, so it looks exactly like the RSVP page.
import { renderQuestion } from '../../../widget/src/questions';
import widgetCss from '../../../widget/src/styles.css?inline';
import { Badge, LoadState, Modal, useAction, useConfirm, useLoad } from '../components/ui';
import { must, supabase } from '../lib/supabase';
import type { EventRow, QuestionRow, QuestionScope, QuestionType } from '../lib/types';

const TYPE_LABEL: Record<QuestionType, string> = {
  short_text: 'Short text', long_text: 'Paragraph', single_select: 'Choose one', multi_select: 'Choose several',
  yes_no: 'Yes / No', number: 'Number', date: 'Date',
};
const SCOPE_LABEL: Record<QuestionScope, string> = {
  party: 'Once per family', guest: 'Each attending guest', guest_event: 'Each guest, per event they attend',
};

async function load() {
  const [questions, events] = await Promise.all([
    must(supabase.from('questions').select('*').order('sort_order').order('created_at')) as Promise<QuestionRow[]>,
    must(supabase.from('events').select('*').order('starts_at')) as Promise<EventRow[]>,
  ]);
  // Answer counts decide what's safe to change (delete/retype/remove options).
  const counts = await Promise.all(questions.map(async (q) => {
    const { count, error } = await supabase.from('answers').select('id', { count: 'exact', head: true }).eq('question_id', q.id);
    if (error) throw error;
    return [q.id, count ?? 0] as const;
  }));
  return { questions, events, counts: new Map(counts) };
}

export function Questions() {
  const { data, error, reload } = useLoad(load);
  const act = useAction();
  const { ask, dialog } = useConfirm();
  const [editing, setEditing] = useState<QuestionRow | 'new' | null>(null);
  if (!data) return <LoadState error={error} onRetry={reload} />;
  const { questions, events, counts } = data;

  const move = async (i: number, dir: -1 | 1) => {
    const list = [...questions];
    const j = i + dir;
    if (j < 0 || j >= list.length) return;
    [list[i], list[j]] = [list[j], list[i]];
    if (await act(() => Promise.all(list.map((q, k) => (q.sort_order === (k + 1) * 10 ? null
      : must(supabase.from('questions').update({ sort_order: (k + 1) * 10 }).eq('id', q.id))))))) await reload();
  };
  const toggle = async (q: QuestionRow) => {
    if (await act(() => must(supabase.from('questions').update({ is_active: !q.is_active }).eq('id', q.id)), q.is_active ? 'Question hidden from guests' : 'Question active')) await reload();
  };
  const remove = async (q: QuestionRow) => {
    const n = counts.get(q.id) ?? 0;
    if (n > 0) {
      // Never silently orphan answers: offer to deactivate instead.
      if (q.is_active && await ask('This question has answers', <p>{n} answer{n === 1 ? '' : 's'} would be lost. Deactivate it instead? Guests won’t see it, and the answers stay in exports.</p>, 'Deactivate')) await toggle(q);
      return;
    }
    if (!(await ask(`Delete “${q.label}”?`, <p>No one has answered it yet.</p>, 'Delete', true))) return;
    if (await act(() => must(supabase.from('questions').delete().eq('id', q.id)), 'Question deleted')) await reload();
  };

  return (
    <div className="stack-lg">
      {dialog}
      <div className="page-head">
        <h1>RSVP questions</h1>
        <button className="btn btn-primary" onClick={() => setEditing('new')}>Add question</button>
      </div>
      <div className="card flush table-wrap">
        <table className="table">
          <thead><tr><th>Order</th><th>Question</th><th>Type</th><th>Asked</th><th className="num">Answers</th><th>Status</th><th /></tr></thead>
          <tbody>
            {questions.map((q, i) => (
              <tr key={q.id} className={q.is_active ? '' : 'inactive'}>
                <td className="nowrap">
                  <button className="btn-icon" disabled={i === 0} onClick={() => move(i, -1)} aria-label={`Move “${q.label}” up`}>↑</button>
                  <button className="btn-icon" disabled={i === questions.length - 1} onClick={() => move(i, 1)} aria-label={`Move “${q.label}” down`}>↓</button>
                </td>
                <td><strong>{q.label}</strong>{q.required && <span className="req"> *</span>}{q.help_text && <div className="muted small">{q.help_text}</div>}</td>
                <td>{TYPE_LABEL[q.type]}</td>
                <td className="small">{SCOPE_LABEL[q.scope]}{q.event_id && <> · {events.find((e) => e.id === q.event_id)?.name}</>}{describeShowIf(q, events)}</td>
                <td className="num">{counts.get(q.id) ?? 0}</td>
                <td><Badge kind={q.is_active ? 'responded' : 'not_invited'}>{q.is_active ? 'Active' : 'Hidden'}</Badge></td>
                <td className="row nowrap">
                  <button className="btn btn-sm" onClick={() => setEditing(q)}>Edit</button>
                  <button className="btn btn-sm" onClick={() => toggle(q)}>{q.is_active ? 'Hide' : 'Show'}</button>
                  <button className="btn-icon danger" onClick={() => remove(q)} aria-label={`Delete “${q.label}”`}>🗑</button>
                </td>
              </tr>
            ))}
            {questions.length === 0 && <tr><td colSpan={7} className="muted center">No questions yet.</td></tr>}
          </tbody>
        </table>
      </div>
      {editing && (
        <QuestionEditor question={editing === 'new' ? null : editing} events={events} answerCount={editing === 'new' ? 0 : counts.get(editing.id) ?? 0}
          nextOrder={(questions.length + 1) * 10} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); void reload(); }} />
      )}
    </div>
  );
}

function describeShowIf(q: QuestionRow, events: EventRow[]) {
  const s = q.show_if;
  if (!s) return null;
  if (s.attending === 'any') return <div className="muted">only if attending something</div>;
  if (s.attending === 'none') return <div className="muted">only if attending nothing</div>;
  if (s.attending_event) return <div className="muted">only if attending {events.find((e) => e.id === s.attending_event)?.name ?? '?'}</div>;
  return null;
}

type ShowIfChoice = '' | 'any' | 'none' | `event:${string}`;

function QuestionEditor({ question, events, answerCount, nextOrder, onClose, onSaved }: {
  question: QuestionRow | null; events: EventRow[]; answerCount: number; nextOrder: number; onClose: () => void; onSaved: () => void;
}) {
  const act = useAction();
  const { ask, dialog } = useConfirm();
  const bounds = (question?.options && !Array.isArray(question.options) ? question.options : {}) as { min?: string | number; max?: string | number };
  const [f, setF] = useState({
    label: question?.label ?? '', help_text: question?.help_text ?? '', type: question?.type ?? ('short_text' as QuestionType),
    options: Array.isArray(question?.options) ? (question!.options as string[]) : ['Option 1', 'Option 2'],
    min: bounds.min?.toString() ?? '', max: bounds.max?.toString() ?? '',
    required: question?.required ?? false, scope: question?.scope ?? ('party' as QuestionScope), event_id: question?.event_id ?? '',
    show_if: (question?.show_if?.attending ?? (question?.show_if?.attending_event ? `event:${question.show_if.attending_event}` : '')) as ShowIfChoice,
    is_active: question?.is_active ?? true,
  });
  const isSelect = f.type === 'single_select' || f.type === 'multi_select';
  const hasBounds = f.type === 'number' || f.type === 'date';

  const toRow = () => ({
    label: f.label.trim(), help_text: f.help_text.trim() || null, type: f.type, required: f.required, scope: f.scope,
    event_id: f.scope === 'guest_event' && f.event_id ? f.event_id : null, is_active: f.is_active,
    options: isSelect ? f.options.map((o) => o.trim()).filter(Boolean)
      : hasBounds && (f.min || f.max) ? Object.fromEntries(([['min', f.min], ['max', f.max]] as const).filter(([, v]) => v)
          .map(([k, v]) => [k, f.type === 'number' ? Number(v) : v])) : null,
    show_if: f.show_if === '' ? null : f.show_if.startsWith('event:') ? { attending_event: f.show_if.slice(6) } : { attending: f.show_if },
  });

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const row = toRow();
    if (isSelect && (row.options as string[]).length === 0) return void act(async () => { throw new Error('Add at least one option'); });
    // Warn before removing a choice that guests already picked.
    if (question && isSelect && answerCount > 0 && Array.isArray(question.options)) {
      const removed = (question.options as string[]).filter((o) => !(row.options as string[]).includes(o));
      if (removed.length) {
        const answers = await must(supabase.from('answers').select('value').eq('question_id', question.id)) as { value: unknown }[];
        const used = removed.filter((o) => answers.some((a) => a.value === o || (Array.isArray(a.value) && a.value.includes(o))));
        if (used.length && !(await ask('Remove options guests already chose?', <p>Guests already picked <strong>{used.join(', ')}</strong>. Their answers stay saved but won’t match any option, and they’ll need to choose again if they edit their RSVP. Consider renaming the option instead.</p>, 'Save anyway', true))) return;
      }
    }
    const ok = await act(() => must(question ? supabase.from('questions').update(row).eq('id', question.id)
      : supabase.from('questions').insert({ ...row, sort_order: nextOrder })), question ? 'Question saved' : 'Question added');
    if (ok) onSaved();
  };

  const setOpt = (i: number, v: string) => setF({ ...f, options: f.options.map((o, k) => (k === i ? v : o)) });
  const moveOpt = (i: number, d: -1 | 1) => {
    const o = [...f.options];
    [o[i], o[i + d]] = [o[i + d], o[i]];
    setF({ ...f, options: o });
  };

  const preview = { id: 'preview', ...toRow(), options: toRow().options } as Parameters<typeof renderQuestion>[0];

  return (
    <Modal title={question ? 'Edit question' : 'Add question'} onClose={onClose} wide>
      {dialog}
      <div className="editor-split">
        <form className="stack" onSubmit={submit}>
          <label className="field"><span>Question</span><input required maxLength={300} value={f.label} onChange={(e) => setF({ ...f, label: e.target.value })} /></label>
          <label className="field"><span>Help text (optional)</span><input maxLength={1000} value={f.help_text} onChange={(e) => setF({ ...f, help_text: e.target.value })} /></label>
          <label className="field"><span>Answer type</span>
            <select value={f.type} disabled={answerCount > 0} onChange={(e) => setF({ ...f, type: e.target.value as QuestionType })}>
              {Object.entries(TYPE_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
            {answerCount > 0 && <small className="muted">Can’t change type: {answerCount} answers exist. Create a new question instead.</small>}
          </label>
          {isSelect && (
            <fieldset className="field"><legend>Options</legend>
              <ol className="options-editor">
                {f.options.map((o, i) => (
                  <li key={i} className="row">
                    <input value={o} aria-label={`Option ${i + 1}`} onChange={(e) => setOpt(i, e.target.value)} />
                    <button type="button" className="btn-icon" disabled={i === 0} onClick={() => moveOpt(i, -1)} aria-label="Move up">↑</button>
                    <button type="button" className="btn-icon" disabled={i === f.options.length - 1} onClick={() => moveOpt(i, 1)} aria-label="Move down">↓</button>
                    <button type="button" className="btn-icon danger" onClick={() => setF({ ...f, options: f.options.filter((_, k) => k !== i) })} aria-label={`Remove option ${o}`}>×</button>
                  </li>
                ))}
              </ol>
              <button type="button" className="btn btn-sm" onClick={() => setF({ ...f, options: [...f.options, ''] })}>+ Add option</button>
            </fieldset>
          )}
          {hasBounds && (
            <div className="grid-2">
              <label className="field"><span>Minimum (optional)</span><input type={f.type} value={f.min} onChange={(e) => setF({ ...f, min: e.target.value })} /></label>
              <label className="field"><span>Maximum (optional)</span><input type={f.type} value={f.max} onChange={(e) => setF({ ...f, max: e.target.value })} /></label>
            </div>
          )}
          <label className="field"><span>Ask it</span>
            <select value={f.scope} onChange={(e) => setF({ ...f, scope: e.target.value as QuestionScope })}>
              {Object.entries(SCOPE_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
          </label>
          {f.scope === 'guest_event' && (
            <label className="field"><span>For which event?</span>
              <select value={f.event_id} onChange={(e) => setF({ ...f, event_id: e.target.value })}>
                <option value="">Every event (asked under each one)</option>
                {events.map((ev) => <option key={ev.id} value={ev.id}>{ev.name}</option>)}
              </select>
            </label>
          )}
          <label className="field"><span>Only show if…</span>
            <select value={f.show_if} onChange={(e) => setF({ ...f, show_if: e.target.value as ShowIfChoice })}>
              <option value="">{f.scope === 'guest' ? 'Default (guest attends at least one event)' : 'Always'}</option>
              <option value="any">{f.scope === 'party' ? 'Someone in the family' : 'The guest'} is attending at least one event</option>
              <option value="none">{f.scope === 'party' ? 'Nobody in the family' : 'The guest'} is attending anything</option>
              {events.map((ev) => <option key={ev.id} value={`event:${ev.id}`}>Attending {ev.name}</option>)}
            </select>
          </label>
          <label className="check"><input type="checkbox" checked={f.required} onChange={(e) => setF({ ...f, required: e.target.checked })} /> Required</label>
          <label className="check"><input type="checkbox" checked={f.is_active} onChange={(e) => setF({ ...f, is_active: e.target.checked })} /> Active (shown to guests)</label>
          <div className="row-end"><button type="button" className="btn" onClick={onClose}>Cancel</button><button className="btn btn-primary">Save</button></div>
        </form>
        <aside>
          <h3 className="muted small upper">Preview</h3>
          <WidgetPreview question={preview} />
        </aside>
      </div>
    </Modal>
  );
}

/** Renders the question with the real widget code inside a Shadow DOM. */
function WidgetPreview({ question }: { question: Parameters<typeof renderQuestion>[0] }) {
  const host = useRef<HTMLDivElement>(null);
  const [value, setValue] = useState<unknown>(null);
  const key = JSON.stringify(question);
  useEffect(() => {
    const el = host.current!;
    const root = el.shadowRoot ?? el.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = widgetCss;
    const wrap = document.createElement('div');
    wrap.className = 'nd-root';
    wrap.style.padding = '16px';
    const card = document.createElement('div');
    card.className = 'nd-card';
    card.appendChild(renderQuestion(question, value as never, 'pv', (v) => setValue(v)));
    wrap.appendChild(card);
    root.replaceChildren(style, wrap);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return <div ref={host} className="preview-host" />;
}
