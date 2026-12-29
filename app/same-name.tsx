"use client";

// The vamp check on the page, both chains: the opened coin's card, and the chip on a feed row.
import { useEffect, useState } from "react";
import { span } from "@/lib/format";
import type { NameChain, OpenName, RowName } from "@/lib/same-name-read";
import { compactUsd } from "./cards";

const LABEL = { vamp: "VAMP", reused: "Name reused", first: "First of its name", unknown: "Not checked" } as const;
const TITLE = {
  vamp: "Looks like a copy of an older coin. A warning only: Buy still works",
  reused: "An older coin has this name, but this one does not look like a copy of it",
  first: "No older coin with real holders under this ticker among those GMGN lists. Not proof that it is safe",
  unknown: "The check has no answer: this says nothing about the coin",
} as const;
/** The site is read in the background: asked again this soon until it is in, then once a minute. */
const SOON_MS = 2_500;
const AGAIN_MS = 60_000;

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

const CoinLink = ({ chain, address }: { chain: NameChain; address: string }) => (
  <a href={`https://gmgn.ai/${chain}/token/${address}`} target="_blank" rel="noopener noreferrer">
    {short(address)}
  </a>
);

export function SameNameCard({ chain, address }: { chain: NameChain; address: string }) {
  const [got, setGot] = useState<{ address: string; name: OpenName | null } | null>(null);
  useEffect(() => {
    let stop = false;
    let timer: ReturnType<typeof setTimeout>;
    const load = async () => {
      const res = await fetch("/api/same-name", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chain, address }) }).catch(() => null);
      const name = res?.ok ? ((await res.json().catch(() => null)) as OpenName | null) : null;
      if (stop) return;
      setGot({ address, name });
      timer = setTimeout(() => void load(), name?.site === "reading" ? SOON_MS : name?.label === "unknown" || !name ? SOON_MS * 8 : AGAIN_MS);
    };
    void load();
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [chain, address]);

  // Never the last coin's answer under this one.
  if (got?.address !== address) return <p className="same-name unknown" role="status"><b>Checking the name…</b></p>;
  const n = got.name;
  if (!n) return <p className="same-name unknown" role="status"><b>{LABEL.unknown}</b> the desk did not answer</p>;
  const notes: { text: string; bad?: boolean }[] = [];
  if (n.site === "this" || n.site === "both") notes.push({ text: n.site === "this" ? "Its website lists this address (a plus, not proof: anyone can make a site)" : "Its website lists this address and an older coin's" });
  if (n.site === "rival") notes.push({ text: "Its website lists an older coin's address", bad: true });
  if (n.site === "none") notes.push({ text: "Its website does not show this address" });
  if (n.site === "unread") notes.push({ text: "Its website could not be read" });
  if (n.site === "reading") notes.push({ text: "Reading its website…" });
  if (n.x.linked && !n.x.account) notes.push({ text: "Its X link is a post, search or community, not an account of its own" });
  if (n.oldNames.length > 0) notes.push({ text: `Its X account had ${n.oldNames.length} other name${n.oldNames.length > 1 ? "s" : ""}: ${n.oldNames.slice(0, 4).map((x) => `@${x}`).join(", ")}`, bad: n.oldNames.length > 1 });
  return (
    <section className={`same-name ${n.label}`} aria-label="Name check">
      <p role="status" title={TITLE[n.label]}>
        <b>{LABEL[n.label]}</b> {n.why}
      </p>
      {n.leader ? (
        <p className="bad">
          A newer coin with this name has more holders: <CoinLink chain={chain} address={n.leader.address} /> {n.leader.holders.toLocaleString()} holders{n.leader.capUsd != null ? `, $${compactUsd(n.leader.capUsd)}` : ""}
        </p>
      ) : null}
      {n.rivals.length > 0 ? (
        <ul>
          {n.rivals.map((r) => (
            <li key={r.address}>
              <CoinLink chain={chain} address={r.address} />
              <span>{span(r.olderMs)} older</span>
              <span>{r.holders.toLocaleString()} holders</span>
              <span>{r.capUsd != null ? `$${compactUsd(r.capUsd)}` : "—"}</span>
              {r.sameX ? <i>same X</i> : null}
              {r.sameSite ? <i>same website</i> : null}
            </li>
          ))}
        </ul>
      ) : null}
      {notes.map((x) => (
        <p key={x.text} className={x.bad ? "bad" : "note"}>{x.text}</p>
      ))}
    </section>
  );
}

/** Rows: a copy or a reused name, or that it was not checked. The first of a name shows nothing, so it never reads as a pass. */
export function NameChip({ name }: { name: RowName | null | undefined }) {
  if (name?.label === "first") return null;
  const label = name?.label ?? "unknown";
  return (
    <i className={`name-chip ${label}`} title={name ? `${name.why}. ${TITLE[label]}` : TITLE.unknown}>
      {label === "vamp" ? "VAMP" : label === "reused" ? "name reused" : "name not checked"}
    </i>
  );
}
