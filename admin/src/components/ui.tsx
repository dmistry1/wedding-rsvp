// Small shared UI pieces: toasts, modal, confirm dialog, badges, data loading.
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { errorMessage } from '../lib/supabase';

// ---- toasts -------------------------------------------------------------------
type Toast = { id: number; text: string; kind: 'ok' | 'error' };
const ToastCtx = createContext<(text: string, kind?: Toast['kind']) => void>(() => {});
export const useToast = () => useContext(ToastCtx);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const push = useCallback((text: string, kind: Toast['kind'] = 'ok') => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t, { id, text, kind }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), kind === 'error' ? 7000 : 3500);
  }, []);
  return (
    <ToastCtx.Provider value={push}>
      {children}
      <div className="toasts" role="status" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={`toast toast-${t.kind}`}>{t.text}</div>
        ))}
      </div>
    </ToastCtx.Provider>
  );
}

/** Wraps an async action with a toast on failure; returns whether it worked. */
export function useAction() {
  const toast = useToast();
  return useCallback(
    async (fn: () => Promise<unknown>, success?: string): Promise<boolean> => {
      try {
        await fn();
        if (success) toast(success);
        return true;
      } catch (e) {
        toast(errorMessage(e), 'error');
        return false;
      }
    },
    [toast],
  );
}

// ---- modal --------------------------------------------------------------------
export function Modal({ title, onClose, children, wide }: { title: string; onClose: () => void; children: ReactNode; wide?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current!;
    // Native dialog: focus trap + Esc for free. No close() in cleanup: the
    // element is removed on unmount anyway, and close() would fire onClose
    // (which, under StrictMode's double effects, closes a just-opened modal).
    if (!d.open) d.showModal();
  }, []);
  return (
    <dialog ref={ref} className={`modal ${wide ? 'modal-wide' : ''}`} onClose={onClose} aria-labelledby="modal-title">
      <div className="modal-head">
        <h2 id="modal-title">{title}</h2>
        <button className="btn-icon" onClick={onClose} aria-label="Close">×</button>
      </div>
      <div className="modal-body">{children}</div>
    </dialog>
  );
}

export function useConfirm() {
  const [state, setState] = useState<{ title: string; body: ReactNode; confirm: string; danger?: boolean; resolve: (ok: boolean) => void } | null>(null);
  const ask = (title: string, body: ReactNode, confirm = 'Confirm', danger = false) =>
    new Promise<boolean>((resolve) => setState({ title, body, confirm, danger, resolve }));
  const close = (ok: boolean) => {
    state?.resolve(ok);
    setState(null);
  };
  const dialog = state ? (
    <Modal title={state.title} onClose={() => close(false)}>
      <div className="stack">{state.body}</div>
      <div className="row-end">
        <button className="btn" onClick={() => close(false)}>Cancel</button>
        <button className={`btn ${state.danger ? 'btn-danger' : 'btn-primary'}`} onClick={() => close(true)} autoFocus>
          {state.confirm}
        </button>
      </div>
    </Modal>
  ) : null;
  return { ask, dialog };
}

// ---- data loading -----------------------------------------------------------------
export function useLoad<T>(load: () => Promise<T>, deps: unknown[] = []) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const loadRef = useRef(load);
  loadRef.current = load;
  const reload = useCallback(async () => {
    setLoading(true);
    try {
      setData(await loadRef.current());
      setError(null);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setLoading(false);
    }
  }, []);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => void reload(), deps);
  return { data, error, loading, reload, setData };
}

export function LoadState({ error, onRetry }: { error: string | null; onRetry: () => void }) {
  if (error)
    return (
      <div className="card error-card" role="alert">
        <p>Couldn’t load: {error}</p>
        <button className="btn" onClick={onRetry}>Try again</button>
      </div>
    );
  return <div className="loading"><span className="spinner" /> Loading…</div>;
}

export const Badge = ({ kind, children }: { kind: string; children: ReactNode }) => (
  <span className={`badge badge-${kind}`}>{children}</span>
);

export function CopyButton({ text, label = 'Copy' }: { text: string; label?: string }) {
  const toast = useToast();
  return (
    <button
      className="btn btn-sm"
      disabled={!text}
      onClick={async () => {
        await navigator.clipboard.writeText(text);
        toast('Copied to clipboard');
      }}
    >
      {label}
    </button>
  );
}
