// Entry point. Finds <div id="nd-rsvp"> and mounts the RSVP app inside a
// Shadow DOM so Squarespace CSS can't reach in and ours can't leak out.
//
// Safe to load twice (Squarespace editor, duplicate Code Blocks): the second
// load only mounts containers that aren't mounted yet.
import css from './styles.css?inline';
import { createApi } from './api';
import { RsvpApp } from './app';

declare global {
  interface Window {
    NDRSVP?: { version: string; mountAll: () => void };
  }
}

const VERSION = '1.0.0';

// data-* attribute on #nd-rsvp  →  CSS custom property it sets.
const THEME_ATTRS: Record<string, string> = {
  fontHeading: '--nd-font-heading',
  fontBody: '--nd-font-body',
  primary: '--nd-color-primary',
  onPrimary: '--nd-color-on-primary',
  bg: '--nd-color-bg',
  surface: '--nd-color-surface',
  text: '--nd-color-text',
  muted: '--nd-color-muted',
  border: '--nd-color-border',
  radius: '--nd-radius',
  maxWidth: '--nd-max-width',
  fontDisplay: '--nd-font-display',
  displaySize: '--nd-display-size',
  display: '--nd-color-display',
  heading: '--nd-color-heading',
  headingWeight: '--nd-heading-weight',
  headingSize: '--nd-heading-size',
  radiusButton: '--nd-radius-button',
  radiusField: '--nd-radius-field',
  field: '--nd-color-field',
  fieldBorder: '--nd-color-field-border',
};

function mount(host: HTMLElement) {
  if (host.shadowRoot || host.dataset.ndMounted) return; // idempotent
  host.dataset.ndMounted = VERSION;

  for (const [attr, prop] of Object.entries(THEME_ATTRS)) {
    const v = host.dataset[attr];
    if (v) host.style.setProperty(prop, v);
  }

  // Build-time config, overridable per page (handy for testing).
  const url = host.dataset.supabaseUrl || import.meta.env.VITE_SUPABASE_URL || (import.meta.env.DEV ? location.origin : '');
  const key = host.dataset.supabaseKey || import.meta.env.VITE_SUPABASE_ANON_KEY || (import.meta.env.DEV ? 'dev' : '');

  const root = host.attachShadow({ mode: 'open' });
  const style = document.createElement('style');
  style.textContent = css;
  root.appendChild(style);

  const app = new RsvpApp(host, root, url && key ? createApi({ url, key }) : null);
  app.start().catch((e) => console.error('[nd-rsvp]', e));
}

function mountAll() {
  document.querySelectorAll<HTMLElement>('#nd-rsvp, [data-nd-rsvp]').forEach((el) => {
    try {
      mount(el);
    } catch (e) {
      console.error('[nd-rsvp] mount failed', e);
    }
  });
}

if (!window.NDRSVP) {
  window.NDRSVP = { version: VERSION, mountAll };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mountAll);
  else mountAll();
  // Squarespace's editor (and some page transitions) insert blocks after
  // load; mount the container whenever it shows up.
  let queued = false;
  new MutationObserver(() => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      mountAll();
    });
  }).observe(document.documentElement, { childList: true, subtree: true });
} else {
  window.NDRSVP.mountAll();
}
