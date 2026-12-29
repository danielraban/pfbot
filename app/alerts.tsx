"use client";

import { useEffect, useRef, useState } from "react";
import { activeAlerts, newEvents, sellingSince, type Alert, type AlertInput, type DeskEvent } from "@/lib/alerts";

const MUTE_KEY = "pfbot-alerts-muted";
const TONES: Record<DeskEvent["kind"], number[]> = { bought: [660, 880], sold: [880, 660], stop: [330, 220] };

/** Two short tones from the browser: no sound files. */
function ring(kind: DeskEvent["kind"]): void {
  const ctx = new AudioContext();
  TONES[kind].forEach((hz, i) => {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.frequency.value = hz;
    gain.gain.value = 0.06;
    osc.connect(gain).connect(ctx.destination);
    osc.start(ctx.currentTime + i * 0.12);
    osc.stop(ctx.currentTime + i * 0.12 + 0.1);
  });
  setTimeout(() => void ctx.close(), 500);
}

/** Problems stay on screen until they clear; bought, sold and stops ring once. */
export function Alerts({ state }: { state: AlertInput | null }) {
  const [alerts, setAlerts] = useState<Alert[]>([]);
  const [muted, setMuted] = useState(false);
  // Closed with x: hidden until that problem clears, so a later one on the same coin shows again.
  const [closed, setClosed] = useState<Set<string>>(new Set());
  const last = useRef<AlertInput | null>(null);
  const since = useRef(new Map<string, number>());
  const quiet = useRef(false);

  useEffect(() => {
    quiet.current = localStorage.getItem(MUTE_KEY) === "1";
    setMuted(quiet.current);
  }, []);

  useEffect(() => {
    if (!state) return;
    const now = Date.now();
    since.current = sellingSince(since.current, state.positions, now, state.txStream === false);
    const next = activeAlerts(state, now, since.current);
    setAlerts(next);
    setClosed((c) => (c.size ? new Set([...c].filter((k) => next.some((a) => a.key === k))) : c));
    for (const e of newEvents(last.current, state)) {
      if (!quiet.current) ring(e.kind);
      if (typeof Notification !== "undefined" && Notification.permission === "granted" && document.hidden) new Notification(e.text);
    }
    last.current = state;
  }, [state]);

  const toggle = () => {
    quiet.current = !quiet.current;
    setMuted(quiet.current);
    localStorage.setItem(MUTE_KEY, quiet.current ? "1" : "0");
    // The Live tab's voice obeys this bell too: muting stops what it is saying.
    if (quiet.current && typeof speechSynthesis !== "undefined") speechSynthesis.cancel();
    // Asked on a click, as browsers want. Refused: sounds still work.
    if (!quiet.current && typeof Notification !== "undefined" && Notification.permission === "default") void Notification.requestPermission();
  };

  const shown = alerts.filter((a) => !closed.has(a.key));
  return (
    <div className="alerts">
      <button type="button" className="alerts-bell" onClick={toggle} aria-pressed={!muted} title={muted ? "Sounds off. Click to turn on" : "Sounds on. Click to mute"}>
        {muted ? "Sound off" : "Sound on"}
      </button>
      {shown.length ? (
        <ul role="alert">
          {shown.map((a) => (
            <li key={a.key}>
              {a.text}
              <button type="button" className="alerts-x" aria-label="Close" title="Hide until this clears" onClick={() => setClosed((c) => new Set(c).add(a.key))}>
                ×
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
