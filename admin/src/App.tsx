import { useEffect, useState, type FormEvent } from 'react';
import type { Session } from '@supabase/supabase-js';
import { DEV_LOCAL, devEmail, devSignIn, devSignOut, errorMessage, supabase } from './lib/supabase';
import { Dashboard } from './pages/Dashboard';
import { Guests } from './pages/Guests';
import { Events } from './pages/Events';
import { Questions } from './pages/Questions';
import { SettingsPage } from './pages/Settings';
import { EmailPage } from './pages/Email';

const ROUTES = {
  dashboard: { label: 'Dashboard', el: () => <Dashboard /> },
  guests: { label: 'Guests', el: () => <Guests /> },
  events: { label: 'Events', el: () => <Events /> },
  questions: { label: 'Questions', el: () => <Questions /> },
  email: { label: 'Email', el: () => <EmailPage /> },
  settings: { label: 'Settings', el: () => <SettingsPage /> },
} as const;
type Route = keyof typeof ROUTES;

// Hash routing (#/guests) works on GitHub Pages with no server config.
function useRoute(): Route {
  const read = () => {
    const r = location.hash.replace(/^#\/?/, '').split(/[?/]/)[0];
    return (r in ROUTES ? r : 'dashboard') as Route;
  };
  const [route, setRoute] = useState<Route>(read);
  useEffect(() => {
    const on = () => setRoute(read());
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  return route;
}

type AuthState =
  | { kind: 'loading' }
  | { kind: 'signed_out' }
  | { kind: 'checking'; email: string }
  | { kind: 'unauthorized'; email: string }
  | { kind: 'admin'; email: string };

export function App() {
  const [auth, setAuth] = useState<AuthState>({ kind: 'loading' });

  // Every sign-in is checked against the admins table (via is_admin()).
  // Non-admins are told so and signed out; RLS would show them nothing anyway.
  const verify = async (email: string) => {
    setAuth({ kind: 'checking', email });
    const { data, error } = await supabase.rpc('is_admin');
    if (error || data !== true) {
      setAuth({ kind: 'unauthorized', email });
      if (DEV_LOCAL) devSignOut();
      else await supabase.auth.signOut();
      return;
    }
    setAuth({ kind: 'admin', email });
  };

  useEffect(() => {
    if (DEV_LOCAL) {
      const e = devEmail();
      if (e) void verify(e);
      else setAuth({ kind: 'signed_out' });
      return;
    }
    const onSession = (s: Session | null) => {
      if (s?.user.email) void verify(s.user.email);
      else setAuth((a) => (a.kind === 'unauthorized' ? a : { kind: 'signed_out' }));
    };
    supabase.auth.getSession().then(({ data }) => {
      // Strip ?code=… left by the magic-link (PKCE) redirect.
      if (location.search.includes('code=')) history.replaceState(null, '', location.pathname + location.hash);
      onSession(data.session);
    });
    const { data } = supabase.auth.onAuthStateChange((event, s) => {
      if (event === 'SIGNED_IN' || event === 'SIGNED_OUT') onSession(s);
    });
    return () => data.subscription.unsubscribe();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (auth.kind === 'loading' || auth.kind === 'checking') {
    return <div className="center-screen"><span className="spinner" /> Signing in…</div>;
  }
  if (auth.kind !== 'admin') {
    return <Login unauthorized={auth.kind === 'unauthorized' ? auth.email : null} onDevSignIn={verify} />;
  }
  return <Shell email={auth.email} onSignOut={async () => {
    if (DEV_LOCAL) devSignOut();
    else await supabase.auth.signOut();
    setAuth({ kind: 'signed_out' });
  }} />;
}

// Production sign-in: one shared admin account with a password. Supabase
// checks the password server-side (and rate-limits guesses); the database
// still only lets accounts listed in `admins` see anything. The login email
// is not a secret: it's the shared account's username (VITE_ADMIN_LOGIN_EMAIL).
const ADMIN_LOGIN_EMAIL = import.meta.env.VITE_ADMIN_LOGIN_EMAIL as string | undefined;

function Login({ unauthorized, onDevSignIn }: { unauthorized: string | null; onDevSignIn: (email: string) => void }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    if (DEV_LOCAL) {
      const addr = email.trim().toLowerCase();
      await devSignIn(addr);
      onDevSignIn(addr);
      return;
    }
    if (!ADMIN_LOGIN_EMAIL) return setError('This admin build is missing VITE_ADMIN_LOGIN_EMAIL.');
    setBusy(true);
    const { error } = await supabase.auth.signInWithPassword({ email: ADMIN_LOGIN_EMAIL, password });
    setBusy(false);
    if (error) {
      setPassword('');
      setError(/invalid/i.test(error.message) ? 'That password isn’t right.'
        : /rate|too many/i.test(error.message) ? 'Too many attempts. Wait a few minutes and try again.'
        : errorMessage(error));
    }
    // On success, onAuthStateChange in App takes over.
  };

  return (
    <main className="center-screen">
      <form className="card login" onSubmit={submit}>
        <h1>RSVP Admin</h1>
        {unauthorized && <p className="error" role="alert">{unauthorized} isn’t authorized.</p>}
        {DEV_LOCAL ? (
          <label className="field">
            <span>Email</span>
            <input type="email" required autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} autoFocus />
          </label>
        ) : (
          <>
            {/* Hidden username so password managers save the right account. */}
            <input type="email" name="username" autoComplete="username" value={ADMIN_LOGIN_EMAIL ?? ''} readOnly hidden />
            <label className="field">
              <span>Password</span>
              <input type="password" required autoComplete="current-password" value={password}
                onChange={(e) => setPassword(e.target.value)} autoFocus />
            </label>
          </>
        )}
        {error && <p className="error" role="alert">{error}</p>}
        <button className="btn btn-primary" disabled={busy}>
          {DEV_LOCAL ? 'Sign in (local dev)' : busy ? 'Signing in…' : 'Sign in'}
        </button>
        {DEV_LOCAL && <p className="muted small">Local dev: no password. Seeded admins are admin1@example.com / admin2@example.com.</p>}
      </form>
    </main>
  );
}

// Simple line icons (Lucide-style paths, drawn at 24×24), decorative only:
// every nav item also has a visible text label.
const ICONS: Record<string, string> = {
  dashboard: 'M3 3h7v9H3zM14 3h7v5h-7zM14 12h7v9h-7zM3 16h7v5H3z',
  guests: 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75',
  events: 'M8 2v4M16 2v4M3 10h18M5 4h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2',
  email: 'M4 4h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2M22 6l-10 7L2 6',
  questions: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20M9.1 9a3 3 0 0 1 5.8 1c0 2-3 3-3 3M12 17h.01',
  settings: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1',
  more: 'M5 12h.01M12 12h.01M19 12h.01',
  signout: 'M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9',
};
function Icon({ name }: { name: string }) {
  return (
    <svg className="icon" viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" fill="none"
      stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d={ICONS[name]} /></svg>
  );
}

// Phones: bottom tab bar with at most 5 items (four main pages + More).
const TAB_BAR: Route[] = ['dashboard', 'guests', 'events', 'email'];
const MORE: Route[] = ['questions', 'settings'];

function Shell({ email, onSignOut }: { email: string; onSignOut: () => void }) {
  const route = useRoute();
  const [moreOpen, setMoreOpen] = useState(false);
  useEffect(() => {
    document.title = `${ROUTES[route].label} · RSVP Admin`;
    setMoreOpen(false);
  }, [route]);
  useEffect(() => {
    if (!moreOpen) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setMoreOpen(false);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [moreOpen]);
  return (
    <div className="shell">
      <header className="topbar">
        <strong className="brand">RSVP Admin</strong>
        <nav aria-label="Main" className="nav-desktop">
          {(Object.keys(ROUTES) as Route[]).map((r) => (
            <a key={r} href={`#/${r}`} aria-current={r === route ? 'page' : undefined}>{ROUTES[r].label}</a>
          ))}
        </nav>
        <div className="who">
          <span className="muted small who-email">{email}{DEV_LOCAL && ' (local)'}</span>
          <button className="btn btn-sm" onClick={onSignOut}>Sign out</button>
        </div>
      </header>
      <main className="page" key={route}>{ROUTES[route].el()}</main>

      <nav aria-label="Main (mobile)" className="tabbar">
        {TAB_BAR.map((r) => (
          <a key={r} href={`#/${r}`} aria-current={r === route ? 'page' : undefined}>
            <Icon name={r} /><span>{ROUTES[r].label}</span>
          </a>
        ))}
        <button type="button" aria-expanded={moreOpen} aria-controls="more-sheet" onClick={() => setMoreOpen(!moreOpen)}
          className={MORE.includes(route) ? 'active' : undefined}>
          <Icon name="more" /><span>More</span>
        </button>
      </nav>
      {moreOpen && (
        <>
          <div className="sheet-backdrop" onClick={() => setMoreOpen(false)} />
          <div className="sheet" id="more-sheet" role="menu" aria-label="More">
            {MORE.map((r) => (
              <a key={r} role="menuitem" href={`#/${r}`} aria-current={r === route ? 'page' : undefined}>
                <Icon name={r} />{ROUTES[r].label}
              </a>
            ))}
            <button type="button" role="menuitem" onClick={onSignOut}><Icon name="signout" />Sign out</button>
            <p className="muted small sheet-who">Signed in as {email}{DEV_LOCAL && ' (local)'}</p>
          </div>
        </>
      )}
    </div>
  );
}
