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

function Shell({ email, onSignOut }: { email: string; onSignOut: () => void }) {
  const route = useRoute();
  useEffect(() => {
    document.title = `${ROUTES[route].label} · RSVP Admin`;
  }, [route]);
  return (
    <div className="shell">
      <header className="topbar">
        <strong className="brand">RSVP Admin</strong>
        <nav aria-label="Main">
          {(Object.keys(ROUTES) as Route[]).map((r) => (
            <a key={r} href={`#/${r}`} aria-current={r === route ? 'page' : undefined}>{ROUTES[r].label}</a>
          ))}
        </nav>
        <div className="who">
          <span className="muted small">{email}{DEV_LOCAL && ' (local)'}</span>
          <button className="btn btn-sm" onClick={onSignOut}>Sign out</button>
        </div>
      </header>
      <main className="page" key={route}>{ROUTES[route].el()}</main>
    </div>
  );
}
