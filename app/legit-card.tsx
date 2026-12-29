"use client";

import { useEffect, useState } from "react";
import type { LegitView } from "@/lib/legit";

const GRADE = {
  ok: { label: "Safety OK", cls: "first", title: "No red flag among the checks that ran. Not proof that it is safe" },
  caution: { label: "Safety: caution", cls: "reused", title: "Flags that often come before a dump" },
  danger: { label: "Safety: danger", cls: "vamp", title: "A flag that can mean a rug or a coin you cannot sell" },
  unchecked: { label: "Safety not checked", cls: "unknown", title: "A danger check did not run: this says nothing about the coin" },
} as const;

const signed = (n: number) => (n > 0 ? `+${n}` : `${n}`);

export function LegitCard({ mint }: { mint: string }) {
  const [got, setGot] = useState<{ mint: string; view: LegitView | null } | null>(null);
  useEffect(() => {
    let stop = false;
    void fetch(`/api/legit?mint=${mint}`)
      .then((r) => (r.ok ? (r.json() as Promise<LegitView>) : null))
      .catch(() => null)
      .then((view) => !stop && setGot({ mint, view }));
    return () => {
      stop = true;
    };
  }, [mint]);

  if (got?.mint !== mint) return <p className="same-name unknown" role="status"><b>Checking the coin…</b></p>;
  const v = got.view;
  if (!v) return <p className="same-name unknown" role="status"><b>Coin check failed</b> the desk did not answer</p>;
  const g = GRADE[v.safety.grade];
  const r = v.run;
  return (
    <section className={`same-name legit ${g.cls}`} aria-label="Coin check">
      <p role="status">
        <b title={g.title}>{g.label}</b>
        <b className={r.score > 0 ? "up" : r.score < 0 ? "down" : ""} title="The Live feed's signal, -2..+2, without a wallet buy behind it. Display only">
          Run {signed(r.score)}
        </b>
        {r.replay ? <span>replay {signed(r.replay.mean)}% a copy, {r.replay.won}% won (n {r.replay.n})</span> : null}
      </p>
      {v.safety.flags.length || r.reasons.length ? (
        <ul>
          {v.safety.flags.map((f) => (
            <li key={f.key} className={f.level === "danger" ? "bad" : "warn"}>{f.text}</li>
          ))}
          {r.reasons.map((x) => (
            <li key={`run-${x.key}`} className={x.good ? "good" : "warn"}>{x.good ? "+" : "−"} {x.text}</li>
          ))}
        </ul>
      ) : null}
      {v.safety.unknown.length ? <p>Not checked: {v.safety.unknown.join(", ")}</p> : null}
      {v.errors.length ? <p className="bad">{v.errors[0]}</p> : null}
    </section>
  );
}
