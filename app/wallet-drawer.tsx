"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { walletUrl } from "@/lib/format";
import { LIVE_COPY_RULE, LIVE_WATCH_RULE } from "@/lib/copy-book";

export type WalletFact = { label: string; value: string; tone?: string; title?: string };

type DrawerField = { label: string; value: string; placeholder: string; hint: string; save: (v: string) => Promise<void> };

/** One setting: Enter or Save sends it. Shows the saved value again when the wallet's data refreshes. */
function Field({ label, value, placeholder, hint, save }: DrawerField) {
  const [text, setText] = useState(value);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    setText(value);
  }, [value]);
  const submit = (ev: FormEvent) => {
    ev.preventDefault();
    setBusy(true);
    void save(text).finally(() => setBusy(false));
  };
  return (
    <form className="wd-field" onSubmit={submit}>
      <label>
        <span>{label}</span>
        <input value={text} placeholder={placeholder} onChange={(ev) => setText(ev.target.value)} />
      </label>
      <button type="submit" className="ghost sm" disabled={busy || text === value}>
        Save
      </button>
      <small>{hint}</small>
    </form>
  );
}

/** A copied wallet's settings and record, from the right. Native dialog: it keeps focus, and Esc closes it. */
export function WalletDrawer(p: {
  name: string;
  wallet: string;
  handle?: string | null;
  paused?: string | null;
  autoCopy?: boolean;
  /** Why auto copy cannot act on it now: disabled (kept, not checked) or switched on by Watch all (refused). */
  autoCopyBlocked?: "disabled" | "watchAll";
  fields: DrawerField[];
  facts: WalletFact[];
  note: string;
  scoring: boolean;
  onResume: () => void;
  onAutoCopy: () => void;
  onScore: () => void;
  onRemove: () => void;
  onClose: () => void;
}) {
  const box = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    box.current?.showModal();
    // Not the first link: focus on the panel, so nothing lights up on open.
    box.current?.focus();
  }, []);
  return (
    <dialog
      ref={box}
      className="wdrawer"
      tabIndex={-1}
      aria-label={`${p.name} settings`}
      onClose={p.onClose}
      onClick={(ev) => {
        // The backdrop is the dialog itself: a click on the panel lands on a child.
        if (ev.target === box.current) box.current?.close();
      }}
    >
      <div className="wd-body">
        <header>
          <span className="wd-names">
            <strong>{p.name}</strong>
            <a className="ca-link" href={walletUrl(p.wallet)} target="_blank" rel="noreferrer">
              {p.wallet.slice(0, 4)}…{p.wallet.slice(-4)} on pump.fun
            </a>
            {p.handle ? (
              <a className="ca-link" href={`https://x.com/${encodeURIComponent(p.handle)}`} target="_blank" rel="noreferrer">
                @{p.handle}
              </a>
            ) : null}
          </span>
          <button type="button" className="ghost sm" aria-label="Close" onClick={() => box.current?.close()}>
            ×
          </button>
        </header>
        {p.paused ? (
          <button type="button" className="sell sm copybtn" title={`Paused: ${p.paused}`} onClick={p.onResume}>
            Paused today · resume
          </button>
        ) : null}
        <button
          type="button"
          className={`sell sm${p.autoCopy ? " copybtn" : ""}`}
          // Turning it off always works; on is refused for these, so the button says why first.
          disabled={!p.autoCopy && p.autoCopyBlocked != null}
          title={
            !p.autoCopy && p.autoCopyBlocked === "watchAll"
              ? "Switched on by Watch all: watch it by hand first"
              : !p.autoCopy && p.autoCopyBlocked === "disabled"
                ? "Disabled: watch or copy it first"
                : `autoCopy: a watched wallet is copied once its paper copies since then (last 24 h) show ${LIVE_COPY_RULE}; a copied one goes back to watching after ${LIVE_WATCH_RULE}. Checked every minute.${p.autoCopy && p.autoCopyBlocked === "disabled" ? " Not checked while disabled." : ""}`
          }
          onClick={p.onAutoCopy}
        >
          {p.autoCopy ? (p.autoCopyBlocked === "disabled" ? "Auto copy on (idle while disabled) · turn off" : "Auto copy on · turn off") : "Auto copy off · turn on"}
        </button>
        {p.fields.length > 0 ? (
          <section>
            <h3>Exits for its copies</h3>
            {p.fields.map((f) => (
              <Field key={f.label} {...f} />
            ))}
          </section>
        ) : null}
        {p.note ? <p className="meta bad">{p.note}</p> : null}
        <section>
          <h3>Record</h3>
          <dl className="wd-facts">
            {p.facts.map((f) => (
              <div key={f.label} className={f.tone ?? ""} title={f.title}>
                <dt>{f.label}</dt>
                <dd>{f.value}</dd>
              </div>
            ))}
          </dl>
        </section>
        <footer>
          <button type="button" className="ghost sm" disabled={p.scoring} onClick={p.onScore}>
            {p.scoring ? "Scoring…" : "Score"}
          </button>
          <button type="button" className="sell sm danger" title="Stop watching" onClick={p.onRemove}>
            Remove
          </button>
        </footer>
      </div>
    </dialog>
  );
}
