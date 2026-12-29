"use client";

import { useEffect, useRef, useState } from "react";

/** The desk's Agent tab (lib/agent.ts): chat with it, its tick notes and daily reports, spend and on/off. */

type Note = { at: number; kind: "tick" | "report" | "chat" | "error"; text: string; costUsd?: number };
type ChatTurn = { role: "user" | "assistant"; text: string; at: number };
type View = { on: boolean; hasKey: boolean; maxUsdDay: number; tickMin: number; reportHour: number; busy: string | null; spendTodayUsd: number; lastReportDay: string | null; notes: Note[]; chat: ChatTurn[] };

async function post<T>(body: unknown): Promise<T | null> {
  const r = await fetch("/api/agent", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).catch(() => null);
  return r?.ok ? ((await r.json()) as T) : null;
}

const time = (at: number) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

export function AgentView() {
  const [view, setView] = useState<View | null>(null);
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [warn, setWarn] = useState<string | null>(null);
  const end = useRef<HTMLDivElement>(null);
  const load = () => void fetch("/api/agent").then((r) => (r.ok ? r.json() : null)).then((v: View | null) => v && setView(v)).catch(() => undefined);
  useEffect(() => {
    load();
    const id = setInterval(load, 10_000);
    return () => clearInterval(id);
  }, []);
  // Braces: Chrome's scrollIntoView now returns a Promise, and React would call a returned value as the cleanup.
  useEffect(() => {
    end.current?.scrollIntoView({ block: "nearest" });
  }, [view?.chat.length]);

  async function send() {
    const msg = text.trim();
    if (!msg || sending) return;
    setSending(true);
    setText("");
    setView((v) => (v ? { ...v, chat: [...v.chat, { role: "user", text: msg, at: Date.now() }] } : v));
    const r = await post<{ reply: string; warning?: string }>({ action: "chat", text: msg });
    setWarn(r?.warning ?? (r ? null : "No answer from the desk."));
    setSending(false);
    load();
  }

  if (!view) return <div className="panel"><p className="empty">Loading the agent…</p></div>;
  const reports = view.notes.filter((n) => n.kind === "report");
  const notes = view.notes.filter((n) => n.kind !== "report");
  return (
    <div className="agent-page">
      <div className="panel">
        <h2>
          Agent <span className="count">{view.on ? "on" : "off"}</span>
        </h2>
        <p className="meta">
          {view.hasKey
            ? `Read-only for now: it watches, reports and suggests, it changes nothing. Checks in every ${view.tickMin} min, daily review from ${view.reportHour}:00. Today $${view.spendTodayUsd.toFixed(2)} of $${view.maxUsdDay}.`
            : "Add ANTHROPIC_API_KEY to .env and restart the desk to switch it on."}
          {view.busy ? ` · working: ${view.busy}…` : ""}
        </p>
        <div className="view-bar">
          <button type="button" className="ghost sm" disabled={!view.hasKey} onClick={() => void post<View>({ action: "on", on: !view.on }).then((v) => v && setView(v))}>
            {view.on ? "Turn off" : "Turn on"}
          </button>
          <button type="button" className="ghost sm" disabled={!view.hasKey || Boolean(view.busy)} title="Run the daily review now (about $0.50)" onClick={() => void post({ action: "report" }).then(load)}>
            Review now
          </button>
        </div>
      </div>
      <div className="panel agent-chat">
        <h2>Ask it</h2>
        <div className="agent-msgs">
          {view.chat.length === 0 ? <p className="empty">Try: “why did we skip the last coin?”, “which wallets should I copy?”, “how did copies do today?”</p> : null}
          {view.chat.map((t, i) => (
            <div key={i} className={`agent-msg ${t.role}`}>
              <span className="dim">{t.role === "user" ? "You" : "Agent"} · {time(t.at)}</span>
              <p>{t.text}</p>
            </div>
          ))}
          {sending ? <p className="dim">thinking…</p> : null}
          <div ref={end} />
        </div>
        {warn ? <p className="meta down">{warn}</p> : null}
        <form
          className="agent-input"
          onSubmit={(ev) => {
            ev.preventDefault();
            void send();
          }}
        >
          <textarea
            value={text}
            rows={2}
            placeholder={view.hasKey ? "Ask about the bot, a coin (paste its address), a wallet…" : "Needs ANTHROPIC_API_KEY"}
            disabled={!view.hasKey}
            onChange={(ev) => setText(ev.target.value)}
            onKeyDown={(ev) => {
              if (ev.key === "Enter" && !ev.shiftKey) {
                ev.preventDefault();
                void send();
              }
            }}
            aria-label="Message the agent"
          />
          <button type="submit" className="sell sm" disabled={!view.hasKey || sending || !text.trim()}>
            Send
          </button>
        </form>
      </div>
      <div className="panel">
        <h2>
          Daily review <span className="count">{view.lastReportDay ?? "none yet"}</span>
        </h2>
        {reports[0] ? <p className="agent-report">{reports[0].text}</p> : <p className="empty">The first review runs at {view.reportHour}:00, or press Review now.</p>}
      </div>
      <div className="panel">
        <h2>
          Notes <span className="count">{notes.length}</span>
        </h2>
        {notes.length === 0 ? <p className="empty">Nothing flagged yet. It only writes when something needs you.</p> : null}
        {notes.map((n, i) => (
          <div key={i} className={`agent-msg ${n.kind === "error" ? "error" : ""}`}>
            <span className="dim">
              {time(n.at)} · {n.kind}
              {n.costUsd ? ` · $${n.costUsd.toFixed(3)}` : ""}
            </span>
            <p>{n.text}</p>
          </div>
        ))}
      </div>
    </div>
  );
}
