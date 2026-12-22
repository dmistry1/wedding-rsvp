// The guest RSVP flow: search → (choose) → form → review → done.
// Read-only summary when RSVPs are closed.
import { ApiError, type Api } from './api';
import { h } from './dom';
import { buildIcs, downloadFile, formatAnswer, formatDate, groupByDay } from './format';
import {
  addGuest, answerKey, applies, attendingEvents, bringingGuests, buildPayload, canAddGuests, eventQuestions, fieldId,
  guestById, COUNTRIES, guestName, guestQuestions, initState, partyQuestions, plusOnes, removeGuest, respKey,
  roomForMore, setBringing, setBringingAny, validate, visibleGuestIds, type FormState,
} from './logic';
import { renderQuestion } from './questions';
import type { PublicSettings, SearchMatch, Status, SubmitResult } from './types';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Friendly copy for server error codes (see rsvp_submit). */
function errorText(e: unknown): string {
  if (!(e instanceof ApiError)) return 'Something went wrong. Please try again.';
  switch (e.code) {
    case 'NETWORK':
      return 'We couldn’t reach the server. Check your connection and try again.';
    case 'RSVP_CLOSED':
      return 'RSVPs are now closed.';
    case 'TOO_MANY_REQUESTS':
      return 'You’ve updated your RSVP many times in the last hour. Please try again a little later.';
    case 'PARTY_NOT_FOUND':
      return 'We couldn’t find that invitation. Please search again.';
    case 'INCOMPLETE':
    case 'REQUIRED_MISSING':
    case 'INVALID_ANSWER':
    case 'PLUS_ONE_NAME_REQUIRED':
    case 'TOO_MANY_GUESTS':
    case 'PHONE_REQUIRED':
      return e.detail || 'Please check your answers.';
    default:
      return 'Something went wrong. Please try again.';
  }
}

/** One or two people: their first names ("Priya", "Ashish & Nimisha").
 *  Three or more: the party's name ("The Mehta Family"). */
function greeting(s: FormState): string {
  const firsts = s.data.guests.filter((g) => !g.is_plus_one && g.first_name).map((g) => g.first_name!.trim());
  if (firsts.length === 1) return firsts[0];
  if (firsts.length === 2) return `${firsts[0]} & ${firsts[1]}`;
  return s.data.party.label;
}

export class RsvpApp {
  private view: HTMLElement;
  private live: HTMLElement;
  private settings: PublicSettings | null = null;
  private state: FormState | null = null;
  private lastQuery = '';
  private lastResult: SubmitResult | null = null;

  constructor(private host: HTMLElement, root: ShadowRoot, private api: Api | null) {
    this.live = h('div', { class: 'nd-visually-hidden', 'aria-live': 'polite', 'aria-atomic': 'true' });
    this.view = h('div', { class: 'nd-view' });
    root.appendChild(h('div', { class: 'nd-root', role: 'region', 'aria-label': 'RSVP' }, this.live, this.view));
  }

  // ---- plumbing ------------------------------------------------------------

  private get tz() {
    return this.state?.data.settings.timezone ?? this.settings?.timezone ?? 'America/Mazatlan';
  }

  private announce(msg: string) {
    this.live.textContent = '';
    requestAnimationFrame(() => (this.live.textContent = msg));
  }

  /** Swap the current screen; move focus to its heading for screen readers. */
  private show(el: HTMLElement, opts: { focus?: boolean } = {}) {
    this.view.replaceChildren(el);
    if (opts.focus === false) return;
    const rect = this.host.getBoundingClientRect();
    if (rect.top < 0) this.host.scrollIntoView({ behavior: 'smooth', block: 'start' });
    el.querySelector<HTMLElement>('[data-focus]')?.focus({ preventScroll: true });
  }

  private loading(text = 'Loading…') {
    this.show(h('div', { class: 'nd-loading', 'aria-busy': 'true' }, h('span', { class: 'nd-spinner' }), text), {
      focus: false,
    });
    this.announce(text);
  }

  /** Points guests at the couple directly. */
  private contactLine(prefix: string) {
    const names = this.state?.data.settings.couple_names ?? this.settings?.couple_names;
    return names ? h('p', { class: 'nd-muted' }, `${prefix} reach out to ${names} directly.`) : null;
  }

  private heading(text: string, level: 'h2' | 'h3' = 'h2') {
    return h(level, { class: 'nd-title', tabindex: '-1', 'data-focus': true }, text);
  }

  // ---- start ---------------------------------------------------------------

  async start() {
    if (!this.api) {
      this.show(h('div', { class: 'nd-card' }, h('p', null, 'The RSVP form isn’t configured yet.')));
      return;
    }
    this.loading();
    try {
      this.settings = await this.api.settings();
    } catch (e) {
      this.fatal(e, () => this.start());
      return;
    }
    // Personal link (e.g. from a WhatsApp reminder): …/rsvp#rsvp=<party id>
    const id = this.linkedParty();
    if (id) await this.openParty(id);
    else this.showSearch();
    // Same-page links change only the hash (no reload).
    window.addEventListener('hashchange', () => {
      const next = this.linkedParty();
      if (next && next !== this.state?.data.party.id) void this.openParty(next);
    });
  }

  private linkedParty(): string | null {
    const m = /[#&?]rsvp=([0-9a-f-]{36})/i.exec(location.hash + location.search);
    return m && UUID_RE.test(m[1]) ? m[1] : null;
  }

  private fatal(e: unknown, retry: () => void) {
    this.show(
      h('div', { class: 'nd-card nd-center' },
        h('p', { role: 'alert' }, errorText(e)),
        h('button', { class: 'nd-btn nd-btn-primary', type: 'button', onclick: retry, 'data-focus': true }, 'Try again'),
      ),
    );
  }

  // ---- 1. search -------------------------------------------------------------

  private showSearch(message?: string) {
    const s = this.settings!;
    const input = h('input', {
      id: 'nd-name', class: 'nd-input', type: 'text', autocomplete: 'name', autocapitalize: 'words',
      spellcheck: 'false', maxlength: 200, value: this.lastQuery, 'aria-describedby': 'nd-search-msg',
    });
    const btn = h('button', { class: 'nd-btn nd-btn-primary', type: 'submit' }, 'Find my invitation');
    const msg = h('div', { id: 'nd-search-msg', 'aria-live': 'polite' }, message ? h('p', { class: 'nd-error' }, message) : null);
    const results = h('div', { class: 'nd-results' });

    const form = h('form', {
      class: 'nd-search', novalidate: true,
      onsubmit: async (ev: Event) => {
        ev.preventDefault();
        const q = input.value.trim().replace(/\s+/g, ' ');
        this.lastQuery = q;
        results.replaceChildren();
        if (q.split(' ').length < 2 || q.replace(/ /g, '').length < 4) {
          msg.replaceChildren(h('p', { class: 'nd-error' }, 'Please enter your first and last name.'));
          input.setAttribute('aria-invalid', 'true');
          input.focus();
          return;
        }
        input.removeAttribute('aria-invalid');
        btn.disabled = true;
        btn.textContent = 'Searching…';
        msg.replaceChildren();
        try {
          const matches = await this.api!.search(q);
          if (matches.length === 1) {
            await this.openParty(matches[0].party_id);
            return;
          }
          if (matches.length === 0) {
            msg.replaceChildren(
              h('p', null, 'Hmm, we couldn’t find an invitation under that name.'),
            );
          } else {
            results.replaceChildren(this.renderMatches(matches));
            this.announce(`${matches.length} possible matches found`);
            results.querySelector('button')?.focus();
          }
        } catch (e) {
          msg.replaceChildren(h('p', { class: 'nd-error', role: 'alert' }, errorText(e)));
        }
        btn.disabled = false;
        btn.textContent = 'Find my invitation';
      },
    },
      h('label', { class: 'nd-label', for: 'nd-name' }, 'Enter your first and last name'),
      h('div', { class: 'nd-search-row' }, input, btn),
    );

    this.show(
      h('div', { class: 'nd-card nd-search-card' },
        h('p', { class: 'nd-eyebrow' }, s.couple_names),
        this.heading('RSVP'),
        s.rsvp_open
          ? s.deadline && h('p', { class: 'nd-muted' }, `Kindly respond by ${formatDate(s.deadline, this.tz)}.`)
          : h('p', { class: 'nd-muted' }, 'RSVPs are now closed. You can still look up your response.'),
        form, msg, results,
      ),
    );
    if (!message) input.focus({ preventScroll: true });
  }

  private renderMatches(matches: SearchMatch[]) {
    return h('div', null,
      h('p', { class: 'nd-label' }, 'Is this you?'),
      h('ul', { class: 'nd-matches', role: 'list' },
        matches.map((m) =>
          h('li', null,
            h('button', {
              class: 'nd-match', type: 'button', onclick: () => this.openParty(m.party_id),
              'aria-label': `${m.first_name} ${m.last_initial}., ${m.party_label}. This is me`,
            },
              h('span', { class: 'nd-match-name' }, `${m.first_name} ${m.last_initial}.`),
              h('span', { class: 'nd-muted' }, m.party_label),
              h('span', { class: 'nd-match-cta', 'aria-hidden': 'true' }, 'This is me →'),
            ),
          ),
        ),
      ),
    );
  }

  // ---- 2. load party ----------------------------------------------------------

  private async openParty(partyId: string) {
    this.loading('Loading your invitation…');
    try {
      const data = await this.api!.getParty(partyId);
      if (!data) {
        this.showSearch('We couldn’t find that invitation. Please search again.');
        return;
      }
      this.state = initState(data);
      if (data.settings.rsvp_open) this.showForm();
      else this.showReadOnly();
    } catch (e) {
      this.fatal(e, () => this.openParty(partyId));
    }
  }

  // ---- 3. form -----------------------------------------------------------------

  private showForm(focusId?: string) {
    const s = this.state!;
    const tz = this.tz;
    const refreshers: (() => void)[] = [];
    // A region re-renders itself from state whenever an attendance choice
    // changes (questions/plus-one fields appear and disappear). Inputs write
    // to state as you type, so nothing is lost on re-render.
    const region = (build: () => (Node | null)[], cls = '') => {
      const el = h('div', { class: cls });
      const r = () => el.replaceChildren(...build().filter((n): n is Node => !!n));
      r();
      refreshers.push(r);
      return el;
    };
    const refreshAll = () => refreshers.forEach((r) => r());

    const setStatus = (gid: string, eid: string, st: Status) => {
      s.statuses.set(respKey(gid, eid), st);
      refreshAll();
    };

    const hasResponded = s.data.responses.length > 0;
    const errorBox = h('div', { class: 'nd-errors', tabindex: '-1', hidden: true });

    const plusOneFields = (gid: string, title = 'Who are you bringing?', remove?: Node) => {
      const n = s.names.get(gid) ?? { first: '', last: '' };
      s.names.set(gid, n);
      const update = () => {
        const name = guestName(s, guestById(s, gid)!);
        this.view.querySelectorAll(`[data-gname="${gid}"]`).forEach((el) => (el.textContent = name));
        this.view.querySelectorAll(`[data-remove="${gid}"]`).forEach((el) => el.setAttribute('aria-label', `Remove ${name}`));
      };
      const first = h('input', { id: fieldId.plusOne(gid), class: 'nd-input', autocomplete: 'off', maxlength: 100, value: n.first });
      const last = h('input', { id: `${fieldId.plusOne(gid)}-last`, class: 'nd-input', autocomplete: 'off', maxlength: 100, value: n.last });
      first.addEventListener('input', () => { n.first = first.value; update(); });
      last.addEventListener('input', () => { n.last = last.value; update(); });
      return h('div', { class: 'nd-plusone' },
        h('div', { class: 'nd-plusone-head' }, h('p', { class: 'nd-label' }, title), remove ?? null),
        h('div', { class: 'nd-name-row' },
          h('div', { class: 'nd-field' }, h('label', { class: 'nd-sublabel', for: first.id }, 'First name', h('span', { class: 'nd-req', 'aria-hidden': 'true' }, ' *')), first),
          h('div', { class: 'nd-field' }, h('label', { class: 'nd-sublabel', for: last.id }, 'Last name'), last),
        ),
      );
    };

    const guestRow = (gid: string, eid: string) => {
      const g = guestById(s, gid)!;
      const name = `st-${gid}-${eid}`;
      const current = s.statuses.get(respKey(gid, eid));
      const opt = (st: Status, label: string, first: boolean) =>
        h('label', { class: `nd-pill nd-pill-${st}` },
          h('input', {
            type: 'radio', name, value: st, class: 'nd-visually-hidden', checked: current === st,
            id: first ? fieldId.status(gid, eid) : undefined,
            onchange: () => setStatus(gid, eid, st),
          }),
          h('span', null, label),
        );
      const extras = region(() => {
        const out: (Node | null)[] = [];
        for (const q of eventQuestions(s, eid)) {
          if (!applies(s, q, gid, eid)) continue;
          const key = answerKey(q.id, gid, eid);
          out.push(renderQuestion(q, s.answers.get(key), fieldId.answer(q.id, gid, eid), (v) => s.answers.set(key, v)));
        }
        return out;
      }, 'nd-extras');
      const labelId = `nd-gl-${gid}-${eid}`;
      const row = h('div', { class: 'nd-guest-row' },
        h('div', { class: 'nd-status', role: 'radiogroup', 'aria-labelledby': labelId },
          h('div', { class: 'nd-guest-name', id: labelId },
            h('span', { 'data-gname': gid }, guestName(s, g)),
            g.is_child ? h('span', { class: 'nd-badge' }, 'Child') : null,
          ),
          h('div', { class: 'nd-pills' }, opt('attending', 'Attending', true), opt('declined', 'Not attending', false)),
        ),
        extras,
      );
      // Keep the radios in step with state (e.g. "Everyone's attending", or
      // "Bringing a guest?" changing), and only show a plus-one who's coming.
      refreshers.push(() => {
        const st = s.statuses.get(respKey(gid, eid));
        row.querySelectorAll<HTMLInputElement>(`input[name="${name}"]`).forEach((r) => (r.checked = r.value === st));
        if (g.is_plus_one) row.hidden = s.bringing.get(gid) !== true;
      });
      if (g.is_plus_one) row.hidden = s.bringing.get(gid) !== true;
      return row;
    };

    const eventCard = (e: (typeof s.data.events)[number]) => {
      const rows = e.guest_ids.map((gid) => guestRow(gid, e.id));
      const allBtn = h('div', { class: 'nd-all' }, h('button', {
        type: 'button', class: 'nd-btn nd-btn-outline',
        onclick: () => {
          for (const gid of visibleGuestIds(s, e.guest_ids)) s.statuses.set(respKey(gid, e.id), 'attending');
          refreshAll();
          this.announce(`Everyone marked as attending ${e.name}`);
        },
      }, h('span', { class: 'nd-tick', 'aria-hidden': 'true' }, '✓'), 'Everyone’s attending'));
      const syncAll = () => (allBtn.hidden = visibleGuestIds(s, e.guest_ids).length < 2);
      syncAll();
      refreshers.push(syncAll);
      const card = h('article', { class: 'nd-event', 'aria-labelledby': `nd-ev-${e.id}` },
        e.image_url ? h('img', { class: 'nd-event-img', src: e.image_url, alt: '', loading: 'lazy' }) : null,
        h('div', { class: 'nd-event-head' },
          h('h4', { class: 'nd-event-name', id: `nd-ev-${e.id}` }, e.name),
          e.attire ? h('p', { class: 'nd-event-meta' }, h('span', { class: 'nd-meta-label' }, 'Attire: '), e.attire) : null,
          e.description ? h('p', { class: 'nd-event-desc' }, e.description) : null,
        ),
        allBtn,
        h('div', { class: 'nd-guests' }, rows),
      );
      return card;
    };

    const guestSection = region(() => {
      const blocks = s.data.guests
        .map((g) => {
          const qs = guestQuestions(s).filter((q) => applies(s, q, g.id, null));
          if (!qs.length) return null;
          return h('div', { class: 'nd-guest-block' },
            h('h4', { class: 'nd-guest-name', 'data-gname': g.id }, guestName(s, g)),
            qs.map((q) => {
              const key = answerKey(q.id, g.id, null);
              return renderQuestion(q, s.answers.get(key), fieldId.answer(q.id, g.id, null), (v) => s.answers.set(key, v));
            }),
          );
        })
        .filter(Boolean);
      return blocks.length ? [h('section', { class: 'nd-section' }, h('h3', { class: 'nd-h3' }, 'About your guests'), blocks)] : [];
    });

    const partySection = region(() => {
      const qs = partyQuestions(s).filter((q) => applies(s, q, null, null));
      if (!qs.length) return [];
      return [h('section', { class: 'nd-section' },
        h('h3', { class: 'nd-h3' }, 'A few more details'),
        qs.map((q) => {
          const key = answerKey(q.id, null, null);
          return renderQuestion(q, s.answers.get(key), fieldId.answer(q.id, null, null), (v) => s.answers.set(key, v));
        }),
      )];
    });

    const phoneInput = h('input', {
      id: fieldId.phone, class: 'nd-input', type: 'tel', autocomplete: 'tel-national', inputmode: 'tel', maxlength: 24,
      value: s.phone, required: true, 'aria-required': 'true', 'aria-describedby': 'nd-phone-help',
    });
    phoneInput.addEventListener('input', () => (s.phone = phoneInput.value));
    const countrySelect = h('select', { id: 'nd-country', class: 'nd-input nd-country', 'aria-label': 'Country code' },
      COUNTRIES.map((c) => h('option', { value: c.code, selected: c.code === s.country }, c.label)));
    countrySelect.addEventListener('change', () => {
      s.country = countrySelect.value;
      phoneInput.placeholder = s.country ? '' : '+52 55 1234 5678';
    });
    const p = s.data.party;
    const contactBlock = h('div', null,
      h('h3', { class: 'nd-h3' }, 'How can we reach you?'),
      p.has_phone
        ? h('p', { class: 'nd-muted' }, `We’ll send wedding updates on WhatsApp to the number ending ${(p.phone_hint ?? '').replace(/\D/g, '')}.`)
        : h('div', { class: 'nd-field' },
            h('label', { class: 'nd-label', for: fieldId.phone }, 'Phone number (WhatsApp)', h('span', { class: 'nd-req', 'aria-hidden': 'true' }, ' *')),
            h('p', { class: 'nd-help', id: 'nd-phone-help' }, 'We’ll send wedding updates here on WhatsApp.'),
            h('div', { class: 'nd-phone-row' }, countrySelect, phoneInput),
          ),
    );

    const review = () => {
      const errors = validate(s);
      if (!errors.length) {
        errorBox.hidden = true;
        this.showReview();
        return;
      }
      errorBox.hidden = false;
      errorBox.replaceChildren(
        h('p', { class: 'nd-errors-title' }, errors.length === 1 ? 'One thing to fix:' : `${errors.length} things to fix:`),
        h('ul', null, errors.slice(0, 8).map((er) =>
          h('li', null, h('button', {
            type: 'button', class: 'nd-link',
            onclick: () => this.focusField(er.target),
          }, er.message)),
        )),
      );
      errorBox.focus();
      this.announce(`${errors.length} ${errors.length === 1 ? 'thing' : 'things'} to fix before you continue`);
    };

    // "Bringing a guest?" — one question per plus-one instead of a
    // Yes/No for them at every event.
    const pos = plusOnes(s);
    // Families who may add guests: one "Bringing any guests?" question, then
    // a name row per guest with "Add another guest". Adding or removing a
    // guest changes the event cards too, so the form is redrawn.
    const redraw = (focusId?: string) => this.showForm(focusId);
    const multiCard = () => {
      const opt = (yes: boolean, label: string) =>
        h('label', { class: 'nd-pill' },
          h('input', {
            type: 'radio', name: 'bring-any', value: yes ? 'yes' : 'no', class: 'nd-visually-hidden',
            checked: s.bringingAny === yes, id: yes ? fieldId.bringing('any') : undefined,
            onchange: () => {
              setBringingAny(s, yes);
              const first = bringingGuests(s)[0];
              redraw(yes && first ? fieldId.plusOne(first.id) : fieldId.bringing('any'));
            },
          }),
          h('span', null, label));
      const guests = bringingGuests(s);
      return h('section', { class: 'nd-card nd-bring' },
        h('h3', { class: 'nd-h3', id: 'nd-bring-l-any' }, 'Bringing any guests?'),
        h('p', { class: 'nd-help' }, 'You’re welcome to bring guests to the celebrations.'),
        h('div', { class: 'nd-pills', role: 'radiogroup', 'aria-labelledby': 'nd-bring-l-any' }, opt(true, 'Yes'), opt(false, 'No')),
        s.bringingAny ? [
          guests.map((g, i) => plusOneFields(g.id, guests.length > 1 ? `Guest ${i + 1}` : 'Who are you bringing?',
            h('button', {
              type: 'button', class: 'nd-link nd-remove', 'aria-label': `Remove ${guestName(s, g)}`, 'data-remove': g.id,
              onclick: () => {
                removeGuest(s, g.id);
                if (!bringingGuests(s).length) s.bringingAny = false;
                redraw(s.bringingAny ? 'nd-add-guest' : fieldId.bringing('any'));
              },
            }, 'Remove'))),
          roomForMore(s)
            ? h('button', {
                type: 'button', id: 'nd-add-guest', class: 'nd-btn nd-btn-outline nd-add-guest',
                onclick: () => redraw(fieldId.plusOne(addGuest(s))),
              }, '+ Add another guest')
            : h('p', { class: 'nd-help' }, 'That’s the most guests we can add here. Please reach out to us for more.'),
          h('p', { class: 'nd-help nd-bring-next' }, 'Then let us know below which events they’ll join.'),
        ] : null,
      );
    };
    const bringingCard = canAddGuests(s) ? multiCard() : pos.length ? h('section', { class: 'nd-card nd-bring' },
      pos.map((g) => {
        const host = guestById(s, g.plus_one_of ?? '');
        const title = pos.length > 1 && host?.first_name ? `Is ${host.first_name} bringing a guest?` : 'Bringing a guest?';
        const name = `bring-${g.id}`;
        const opt = (yes: boolean, label: string) =>
          h('label', { class: 'nd-pill' },
            h('input', {
              type: 'radio', name, value: yes ? 'yes' : 'no', class: 'nd-visually-hidden',
              checked: s.bringing.get(g.id) === yes, id: yes ? fieldId.bringing(g.id) : undefined,
              onchange: () => { setBringing(s, g.id, yes); refreshAll(); },
            }),
            h('span', null, label));
        const labelId = `nd-bring-l-${g.id}`;
        return h('div', { class: 'nd-bring-item' },
          h('h3', { class: 'nd-h3', id: labelId }, title),
          h('p', { class: 'nd-help' }, 'You’re welcome to bring a guest to the celebrations.'),
          h('div', { class: 'nd-pills', role: 'radiogroup', 'aria-labelledby': labelId },
            opt(true, 'Yes'), opt(false, 'No')),
          region(() => s.bringing.get(g.id)
            ? [plusOneFields(g.id), h('p', { class: 'nd-help nd-bring-next' }, 'Then let us know below which events they’ll join.')]
            : []),
        );
      })) : null;

    const deadline = s.data.settings.deadline;
    this.show(
      h('div', { class: 'nd-form' },
        h('div', { class: 'nd-card nd-intro' },
          this.heading(`Welcome, ${greeting(s)}`),
          h('p', { class: 'nd-muted' },
            hasResponded ? 'We have your RSVP. Feel free to make changes below.' : 'We can’t wait to celebrate with you. Please let us know who can make it to each event.',
            deadline ? ` Kindly respond by ${formatDate(deadline, tz)}.` : '',
          ),
          h('button', { type: 'button', class: 'nd-link', onclick: () => this.showSearch() }, 'Not you? Search again'),
        ),
        bringingCard,
        groupByDay(s.data.events, tz).map((day) =>
          h('section', { class: 'nd-day' }, h('h3', { class: 'nd-day-title' }, day.label), day.events.map(eventCard)),
        ),
        guestSection,
        partySection,
        h('section', { class: 'nd-section' }, contactBlock),
        errorBox,
        h('div', { class: 'nd-actions' },
          h('button', { type: 'button', class: 'nd-btn nd-btn-primary', onclick: review }, 'Review RSVP'),
        ),
      ),
    );
    if (focusId) this.focusField(focusId);
  }

  private focusField(id: string) {
    const root = this.view.getRootNode() as ShadowRoot;
    const el = root.getElementById(id);
    if (!el) return;
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    el.focus({ preventScroll: true });
  }

  // ---- 4. review & submit ------------------------------------------------

  private showReview() {
    const s = this.state!;
    const status = h('div', { 'aria-live': 'assertive' });
    const submit = h('button', { type: 'button', class: 'nd-btn nd-btn-primary' }, 'Submit RSVP');
    submit.addEventListener('click', async () => {
      submit.disabled = true;
      submit.textContent = 'Sending…';
      status.replaceChildren();
      try {
        const payload = buildPayload(s);
        this.lastResult = await this.api!.submit(s.data.party.id, payload);
        if ('new_guests' in payload) {
          // Guests added on this form now exist: reload so edits use their real ids.
          const fresh = await this.api!.getParty(s.data.party.id).catch(() => null);
          if (fresh) {
            this.state = initState(fresh);
            this.showDone();
            return;
          }
        }
        // Reflect what's now saved (e.g. the phone number we just stored).
        s.data.responses = [...s.statuses].map(([k, st]) => {
          const [guest_id, event_id] = k.split('|');
          return { guest_id, event_id, status: st };
        });
        if (this.lastResult.phone_hint) {
          s.data.party.has_phone = true;
          s.data.party.phone_hint = this.lastResult.phone_hint;
        }
        this.showDone();
      } catch (e) {
        submit.disabled = false;
        submit.textContent = 'Submit RSVP';
        status.replaceChildren(h('p', { class: 'nd-error', role: 'alert' }, errorText(e)));
        if (e instanceof ApiError && e.code === 'RSVP_CLOSED') {
          s.data.settings.rsvp_open = false;
          submit.remove();
        }
      }
    });
    this.show(
      h('div', { class: 'nd-card' },
        this.heading('Review your RSVP'),
        h('p', { class: 'nd-muted' }, 'Please check everything looks right.'),
        this.summary(),
        status,
        h('div', { class: 'nd-actions' },
          h('button', { type: 'button', class: 'nd-btn', onclick: () => this.showForm() }, 'Edit'),
          submit,
        ),
      ),
    );
  }

  // ---- 5. done -------------------------------------------------------------

  private showDone() {
    const s = this.state!;
    const events = attendingEvents(s);
    this.show(
      h('div', { class: 'nd-card' },
        this.heading('Thank you!'),
        h('p', null, events.length ? 'Your RSVP is saved. We can’t wait to celebrate with you!' : 'Your RSVP is saved. You’ll be missed!'),
        events.length
          ? h('button', {
              type: 'button', class: 'nd-btn nd-btn-primary',
              onclick: () => downloadFile('wedding-events.ics', buildIcs(events, s.data.settings.couple_names), 'text/calendar'),
            }, 'Add my events to calendar')
          : null,
        this.summary(),
        h('p', { class: 'nd-muted' }, 'Need to change something? You can update your RSVP any time before the deadline.'),
        h('div', { class: 'nd-actions' },
          h('button', { type: 'button', class: 'nd-btn', onclick: () => this.showForm() }, 'Edit my RSVP'),
        ),
      ),
    );
    this.announce('Your RSVP was submitted');
  }

  // ---- read-only (closed / past deadline) ---------------------------------

  private showReadOnly() {
    const s = this.state!;
    this.show(
      h('div', { class: 'nd-card' },
        this.heading(`Hi, ${greeting(s)}`),
        h('p', null, 'RSVPs are now closed.'),
        s.data.responses.length ? this.summary() : h('p', { class: 'nd-muted' }, 'We don’t have a response from you on file.'),
        this.contactLine('Need to make a change? Please'),
        h('button', { type: 'button', class: 'nd-link', onclick: () => this.showSearch() }, 'Look up a different invitation'),
      ),
    );
  }

  // ---- shared summary ---------------------------------------------------------

  private summary() {
    const s = this.state!;
    const tz = this.tz;
    const answerItems = (guestId: string | null, eventId: string | null, qs: typeof s.data.questions) =>
      qs
        .filter((q) => applies(s, q, guestId, eventId))
        .map((q) => {
          const v = s.answers.get(answerKey(q.id, guestId, eventId));
          return v === undefined || v === null || v === '' ? null
            : h('li', { class: 'nd-answer' }, h('span', { class: 'nd-muted' }, /[?:]$/.test(q.label) ? `${q.label} ` : `${q.label}: `), formatAnswer(q, v));
        })
        .filter(Boolean);

    const events = groupByDay(s.data.events, tz).flatMap((d) => d.events);
    const guestBlocks = s.data.guests
      .map((g) => {
        const items = answerItems(g.id, null, guestQuestions(s));
        return items.length ? h('li', null, h('strong', null, guestName(s, g)), h('ul', null, items)) : null;
      })
      .filter(Boolean);
    const partyItems = answerItems(null, null, partyQuestions(s));

    return h('div', { class: 'nd-summary' },
      events.map((e) =>
        h('div', { class: 'nd-summary-event' },
          h('h4', { class: 'nd-summary-title' }, e.name,
            h('span', { class: 'nd-muted' }, ` · ${formatDate(e.starts_at, tz)}`)),
          h('ul', { class: 'nd-summary-guests' },
            visibleGuestIds(s, e.guest_ids).map((gid) => {
              const st = s.statuses.get(respKey(gid, e.id));
              return h('li', null,
                h('span', null, guestName(s, guestById(s, gid)!)),
                h('span', { class: `nd-tag nd-tag-${st ?? 'pending'}` },
                  st === 'attending' ? 'Attending' : st === 'declined' ? 'Not attending' : 'No response'),
                h('ul', null, answerItems(gid, e.id, eventQuestions(s, e.id))),
              );
            }),
          ),
        ),
      ),
      guestBlocks.length ? h('div', { class: 'nd-summary-event' }, h('h4', { class: 'nd-summary-title' }, 'Guest details'), h('ul', null, guestBlocks)) : null,
      partyItems.length ? h('div', { class: 'nd-summary-event' }, h('h4', { class: 'nd-summary-title' }, 'Details'), h('ul', null, partyItems)) : null,
    );
  }
}
