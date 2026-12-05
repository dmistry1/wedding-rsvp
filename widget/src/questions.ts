// Renders one custom question as an accessible form control.
// Self-contained so the admin UI can reuse it for its live preview.
import { h, nextId } from './dom';
import type { AnswerValue, Question } from './types';

const selectOptions = (q: Question): string[] =>
  Array.isArray(q.options) ? q.options.filter((o): o is string => typeof o === 'string') : [];
const bound = (q: Question, k: 'min' | 'max') =>
  q.options && typeof q.options === 'object' && !Array.isArray(q.options)
    ? ((q.options as Record<string, unknown>)[k] as string | number | undefined)
    : undefined;

/**
 * @param id      DOM id placed on the control (or the group), used to focus errors
 * @param label   optional override (e.g. "Meal preference for Raj")
 */
export function renderQuestion(
  q: Question,
  value: AnswerValue | undefined,
  id: string,
  onChange: (v: AnswerValue) => void,
  label: string = q.label,
): HTMLElement {
  const helpId = q.help_text ? nextId('help') : undefined;
  const req = q.required ? h('span', { class: 'nd-req', 'aria-hidden': 'true' }, ' *') : null;
  const help = q.help_text ? h('p', { class: 'nd-help', id: helpId }, q.help_text) : null;
  const common = { 'aria-describedby': helpId, 'aria-required': q.required ? 'true' : undefined };

  // Choice-style questions are a fieldset of radios/checkboxes.
  if (q.type === 'single_select' || q.type === 'yes_no' || q.type === 'multi_select') {
    const multi = q.type === 'multi_select';
    const choices: { label: string; value: string | boolean }[] =
      q.type === 'yes_no'
        ? [{ label: 'Yes', value: true }, { label: 'No', value: false }]
        : selectOptions(q).map((o) => ({ label: o, value: o }));
    const name = nextId('q');
    const current = multi ? (Array.isArray(value) ? value : []) : value;
    const pills = choices.map((c, i) => {
      const checked = multi ? (current as string[]).includes(c.value as string) : current === c.value;
      const input = h('input', {
        type: multi ? 'checkbox' : 'radio',
        name,
        id: i === 0 ? id : undefined,
        checked,
        class: 'nd-visually-hidden',
        onchange: () => {
          if (multi) {
            const all = [...group.querySelectorAll<HTMLInputElement>('input')];
            onChange(all.filter((x) => x.checked).map((x) => x.value));
          } else {
            onChange(c.value);
          }
        },
      });
      input.value = String(c.value);
      return h('label', { class: 'nd-pill' }, input, h('span', null, c.label));
    });
    const group = h(
      'fieldset',
      { class: 'nd-field nd-choice', ...common },
      h('legend', { class: 'nd-label' }, label, req),
      help,
      h('div', { class: 'nd-pills' }, pills),
    );
    return group;
  }

  // Everything else is a single labelled input.
  let control: HTMLInputElement | HTMLTextAreaElement;
  if (q.type === 'long_text') {
    control = h('textarea', { id, rows: 4, maxlength: 4000, class: 'nd-input', ...common });
    control.value = typeof value === 'string' ? value : '';
    control.addEventListener('input', () => onChange(control.value));
  } else if (q.type === 'number') {
    control = h('input', {
      id, type: 'number', inputmode: 'numeric', class: 'nd-input nd-input-short',
      min: bound(q, 'min'), max: bound(q, 'max'), ...common,
    });
    control.value = typeof value === 'number' ? String(value) : '';
    control.addEventListener('input', () => {
      const n = (control as HTMLInputElement).valueAsNumber;
      onChange(Number.isFinite(n) ? n : null);
    });
  } else if (q.type === 'date') {
    control = h('input', {
      id, type: 'date', class: 'nd-input nd-input-short', min: bound(q, 'min'), max: bound(q, 'max'), ...common,
    });
    control.value = typeof value === 'string' ? value : '';
    control.addEventListener('input', () => onChange(control.value || null));
  } else {
    control = h('input', { id, type: 'text', maxlength: 500, class: 'nd-input', ...common });
    control.value = typeof value === 'string' ? value : '';
    control.addEventListener('input', () => onChange(control.value));
  }
  return h('div', { class: 'nd-field' }, h('label', { class: 'nd-label', for: id }, label, req), help, control);
}
