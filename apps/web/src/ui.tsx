import { useEffect, useId, useRef, type ReactNode } from "react";
import { errorText } from "./api";

export function Problem({ error }: { error: unknown }) {
  return error ? <p className="problem" role="alert">{errorText(error)}</p> : null;
}
export const Loading = () => <p className="muted" role="status">Loading…</p>;

export function Field({ label, hint, children }: { label: string; hint?: string; children: (id: string) => ReactNode }) {
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {children(id)}
      {hint && <small>{hint}</small>}
    </div>
  );
}

export function Dialog({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => { ref.current?.showModal(); }, []);
  return (
    <dialog ref={ref} aria-labelledby={titleId} onClose={onClose}
      onClick={(e) => { if (e.target === ref.current) ref.current.close(); }}>
      <div className="dialog-body">
        <header><h2 id={titleId}>{title}</h2><button className="plain" onClick={() => ref.current?.close()} aria-label="Close">✕</button></header>
        {children}
      </div>
    </dialog>
  );
}
