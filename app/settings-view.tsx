"use client";

// The Settings page: switches, the setup cards and what each setting is set to.
import type { AutoState } from "./desk-format";
import { useEffect, useState } from "react";
import { fetchAuto, postTrade } from "./desk-api";
import { SENDER_REGIONS, type SenderRegion } from "@/lib/sender-url";
import type { HeliusUsage } from "@/lib/helius-usage";
import { recheckTop } from "@/lib/copy-recheck";

/** Setting groups as cards: name, on/off, value, .env name, what it does. */
export function SetupCards({ groups }: { groups: NonNullable<AutoState["setup"]> }) {
  return (
    <>
        {groups.map((g) => (
          <div key={g.group} className="panel adv-card">
            <header className="adv-head">
              <h2>{g.group}</h2>
            </header>
            <table className="adv-table">
              <thead>
                <tr>
                  <th>Setting</th>
                  <th>Now</th>
                  <th>.env</th>
                  <th>What it does</th>
                </tr>
              </thead>
              <tbody>
                {g.items.map((it) => (
                  <tr key={it.label}>
                    <td>
                      {it.label}
                      {it.on == null ? null : <span className={`auto-chip${it.on ? "" : " off"}`}>{it.on ? "on" : "off"}</span>}
                    </td>
                    <td className="up">{it.value}</td>
                    <td className="dim">{it.env}</td>
                    <td className="wrap dim">{it.note}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ))}
    </>
  );
}

/**
 * Desk switches: turn a rule off without a restart (data/switches.json). On means "as .env says", so a rule .env
 * does not set up shows "off in .env" and cannot be turned on here.
 */
export function Switches({ auto, only, onAuto }: { auto: AutoState; only?: string[]; onAuto: (next: AutoState) => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const list = (auto.switches ?? []).filter((sw) => !only || only.includes(sw.key));
  if (list.length === 0) return null;
  const flip = async (key: string, on: boolean) => {
    setBusy(key);
    const res = await postTrade<{ ok: boolean; error?: string }>({ action: "switch", key, on });
    setNote(res?.ok ? "" : (res?.error ?? "switch not sent"));
    const next = await fetchAuto();
    if (next) onAuto(next);
    setBusy(null);
  };
  return (
    <div className="panel adv-card">
      {only ? null : (
        <header className="adv-head">
          <h2>Switches</h2>
          <p>Turn a rule off at once, no restart; kept after a restart. On = as .env says. Open positions keep their exits, except under away mode.</p>
        </header>
      )}
      <table className="adv-table">
        <tbody>
          {list.map((sw) => {
            const live = sw.envOn && !sw.off;
            return (
              <tr key={sw.key}>
                <td>
                  {sw.label}
                  <span className={`auto-chip${live ? "" : " off"}`}>{!sw.envOn ? "off in .env" : sw.off ? (["away", "copyTrail", "copyTakeProfit"].includes(sw.key) ? "off" : "off here") : "on"}</span>
                </td>
                <td>
                  <button
                    type="button"
                    role="switch"
                    className={`toggle${live ? " on" : ""}${busy === sw.key ? " busy" : ""}`}
                    aria-checked={live}
                    aria-label={`${sw.label}: ${live ? "turn off" : "turn on"}`}
                    disabled={!sw.envOn || busy === sw.key}
                    title={sw.envOn ? (sw.off ? "Turn back on (as .env says)" : "Turn off now") : `Set it up in .env first (${sw.env})`}
                    onClick={() => void flip(sw.key, sw.off)}
                  >
                    <span className="knob" aria-hidden="true" />
                  </button>
                </td>
                <td className="dim">{sw.env}</td>
                <td className="wrap dim">{sw.note}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {note ? <p className="note bad">{note}</p> : null}
    </div>
  );
}

const REGION_NAMES: Record<SenderRegion, string> = { gatekeeper: "Gatekeeper", mainnet: "Mainnet" };
const REGIONS: [string, string][] = [["", ".env"], ...SENDER_REGIONS.map((r): [string, string] => [r, REGION_NAMES[r]])];

/** Helius Sender region: where every buy and sell is sent. Saved in data/switches.json, live at once. */
function SenderRegion({ auto, onAuto }: { auto: AutoState; onAuto: (next: AutoState) => void }) {
  const [busy, setBusy] = useState(false);
  const [ms, setMs] = useState<Record<string, number | null> | null>(null);
  const [note, setNote] = useState("");
  const current = auto.senderRegion ?? "";
  const pick = async (region: string) => {
    setBusy(true);
    const res = await postTrade<{ ok: boolean; error?: string }>({ action: "senderRegion", region: region || null });
    setNote(res?.ok ? "" : (res?.error ?? "not sent"));
    const next = await fetchAuto();
    if (next) onAuto(next);
    setBusy(false);
  };
  const measure = async () => {
    setBusy(true);
    const res = await postTrade<{ ok: boolean; ms?: Record<string, number | null>; error?: string }>({ action: "senderPing" });
    if (res?.ok && res.ms) setMs(res.ms);
    setNote(res?.ok ? "" : (res?.error ?? "not sent"));
    setBusy(false);
  };
  const best = ms ? Object.entries(ms).filter((e): e is [string, number] => e[1] != null).sort((a, b) => a[1] - b[1])[0]?.[0] : undefined;
  return (
    <div className="panel adv-card">
      <header className="adv-head">
        <h2>Sender region</h2>
        <p>Where every buy and sell is sent (Helius Sender, https, HELIUS_API_KEY). Gatekeeper = Helius&apos;s edge (beta.helius-rpc.com); Mainnet = the standard host. .env = HELIUS_SENDER_URL, except a closed legacy Sender URL, which goes to Mainnet. Sends switch at once. Helius RPC reads and websockets follow the choice saved when the desk started, so after a switch restart the desk (a non-Helius SOLANA_RPC_URL never moves) (if Gatekeeper is down: pick Mainnet, then restart). Lowest ping is a guide, not proof: check slots behind with scripts/copy-latency.mjs.</p>
      </header>
      <nav className="tabs" aria-label="Sender region">
        {REGIONS.map(([key, label]) => (
          <button key={key || "env"} type="button" className={current === key ? "on" : ""} disabled={busy} aria-pressed={current === key} onClick={() => void pick(key)}>
            {label}
            {key && ms ? <span className="dim" style={key === best ? { color: "var(--mint)" } : undefined}> {ms[key] == null ? "–" : `${ms[key]} ms`}</span> : null}
          </button>
        ))}
        <button type="button" disabled={busy} onClick={() => void measure()}>
          {busy ? "…" : "Measure"}
        </button>
      </nav>
      {auto.restartMovesReads ? <p className="note bad">Sends use the new choice now; reads and websockets still use the one from boot: restart the desk to move them.</p> : null}
      {note ? <p className="note bad">{note}</p> : null}
    </div>
  );
}

/** Helius credits this cycle, read once when Settings opens. Nothing without HELIUS_PROJECT_ID. */
function HeliusCredits() {
  const [got, setGot] = useState<{ on: boolean; usage?: HeliusUsage; error?: string } | null>(null);
  useEffect(() => {
    let gone = false;
    void fetch("/api/helius-usage")
      .then((r) => (r.ok ? r.json() : { on: true, error: `HTTP ${r.status}` }))
      .catch(() => ({ on: true, error: "no answer" }))
      .then((r) => !gone && setGot(r));
    return () => {
      gone = true;
    };
  }, []);
  if (!got?.on) return null;
  const u = got.usage;
  const n = (x: number) => x.toLocaleString();
  return (
    <div className="panel adv-card">
      <header className="adv-head">
        <h2>Helius credits</h2>
        {u ? <p>{n(u.used)} used of {n(u.limit)}{u.plan ? ` (${u.plan})` : ""}, {n(u.remaining)} left{u.prepaid ? ` plus ${n(u.prepaid)} prepaid` : ""}. Resets {u.end}, in {u.daysLeft} day{u.daysLeft === 1 ? "" : "s"}.</p> : <p>Unavailable: {got.error}</p>}
      </header>
      {u ? <p className={u.short ? "note bad" : "note"}>At this pace: {n(u.projected)} by the reset{u.short ? ", more than you have. Credits run out first." : "."}</p> : null}
      {u?.top.length ? <p className="note">Most used: {u.top.slice(0, 4).map((t) => `${t.name} ${n(t.credits)}`).join(" · ")}</p> : null}
    </div>
  );
}

/** Copy rules saved from the desk (over .env): the under-cap recheck and the oldest coin a copy buys. */
function CopyRules({ auto, onAuto }: { auto: AutoState; onAuto: (next: AutoState) => void }) {
  const [note, setNote] = useState<{ text: string; bad: boolean } | null>(null);
  // Saves one number on blur. Blank goes back to the saved value (blank is not 0: 0 means off / any age).
  const save = (action: string, key: "sec" | "min", was: number, said: (n: number) => string) => (ev: React.FocusEvent<HTMLInputElement>) => {
    const input = ev.currentTarget;
    if (input.value === "") input.value = String(was);
    const n = Number(input.value);
    if (n === was) return;
    void postTrade<{ ok: boolean; error?: string }>({ action, [key]: n }).then(async (res) => {
      setNote(res?.ok ? { text: said(n), bad: false } : { text: `Not set: ${res?.error ?? "no answer"}`, bad: true });
      const next = await fetchAuto();
      if (next) onAuto(next);
      // Refused: the key does not change, so the box would keep showing the refused number.
      if (!res?.ok) input.value = String(was);
    });
  };
  const enter = (ev: React.KeyboardEvent<HTMLInputElement>) => ev.key === "Enter" && ev.currentTarget.blur();
  const min = auto.copyMinCapUsd;
  return (
    <div className="panel adv-card">
      <header className="adv-head">
        <h2>Copy rules</h2>
        <p>Saved here, over .env. Every copied wallet uses them.</p>
      </header>
      <div className="copy-rules">
        <label className="recheck" title={min ? `A copy skipped for a cap under $${min.toLocaleString()} is looked at once more after this many seconds: bought then if the cap is $${min.toLocaleString()}-$${recheckTop(min, auto.copyMaxCapUsd).toLocaleString()} and the wallet still holds it. 0 = off, else 5-60 s.` : "Set COPY_MIN_CAP_USD in .env first: nothing is skipped for its cap yet"}>
          Recheck after
          <input key={auto.copyRecheckSec ?? 0} type="number" min={0} max={60} step={1} defaultValue={auto.copyRecheckSec ?? 0} disabled={!min} onBlur={save("copyRecheck", "sec", auto.copyRecheckSec ?? 0, (s) => (s > 0 ? `Under-cap copies are rechecked once, ${s} s later.` : "Under-cap recheck off."))} onKeyDown={enter} aria-label="Seconds before the one recheck of an under-cap copy, 0 = off" />
          s <span className="dim">· 0 = off</span>
        </label>
        <label className="recheck" title="Copies skip a coin older than this. Saved here, over COPY_MAX_AGE_MIN in .env. 120 = two hours. A coin whose launch time is unknown is skipped too. 0 also weakens the clone-name skip, since the name comes from the age read.">
          Max coin age
          <input key={auto.copyMaxAgeMin ?? 0} type="number" min={0} max={1440} step={1} defaultValue={auto.copyMaxAgeMin ?? 0} onBlur={save("copyMaxAge", "min", auto.copyMaxAgeMin ?? 0, (m) => (m > 0 ? `Copies only buy coins under ${m} min old.` : "Copies buy coins of any age."))} onKeyDown={enter} aria-label="Oldest coin a copy buys, minutes, 0 = any age" />
          min old <span className="dim">· 0 = any age</span>
        </label>
      </div>
      {note ? <p className={note.bad ? "note bad" : "note"}>{note.text}</p> : null}
    </div>
  );
}

export function SettingsView({ auto, onAuto }: { auto: AutoState | null; onAuto: (next: AutoState) => void }) {
  const [group, setGroup] = useState<string | null>(null);
  if (!auto?.on) {
    return (
      <section className="block advisors">
        <div className="panel adv-card">
          <p className="adv-empty">Auto engine is off. Add AUTO_EXIT=1 to .env and restart to see its settings here.</p>
        </div>
      </section>
    );
  }
  const groups = auto.setup ?? [];
  // The picked group, or the first one if it is gone after a refresh (never a blank page).
  const shown = groups.find((g) => g.group === group) ?? groups[0];
  return (
    <section className="block advisors">
      {auto.sizeProblem ? <p className="note bad">{auto.sizeProblem}</p> : null}
      <Switches auto={auto} onAuto={onAuto} />
      <SenderRegion auto={auto} onAuto={onAuto} />
      <HeliusCredits />
      <CopyRules auto={auto} onAuto={onAuto} />
      <nav className="tabs" aria-label="Settings group">
        {groups.map((g) => (
          <button key={g.group} type="button" className={shown?.group === g.group ? "on" : ""} onClick={() => setGroup(g.group)}>
            {g.group}
          </button>
        ))}
      </nav>
      <SetupCards groups={shown ? [shown] : []} />
      <p className="adv-empty">Change a setting in .env, then restart (Ctrl-C, npm start).</p>
    </section>
  );
}
