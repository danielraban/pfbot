#!/usr/bin/env python3
"""Replay the Live feed's signal score (lib/gmgn-facts.ts rowSignal) on paper copies.

Joins data/auto.jsonl paperCopy rows (result, %) to data/gmgn.jsonl facts read at the signal, rebuilds each signal from
data known before the buy (the wallet's paper round trips closed in the 24 h before, other wallets' buys in the 15 min
before), and prints each score's mean, win rate and n, for all buys and for each half by time. Pass a day (YYYY-MM-DD)
to score only buys from that day on. --add=a,b tries candidate facts on top (see ADD). --fast drops GMGN's own facts
(snipers, smart wallets, age): the score the feed shows before GMGN answers.

  python3 -I scripts/replay-feed-signal.py [since-day] [--add=holders200,others2,dev,form7d,liq,age60] [--fast]

Keep the thresholds in step with rowSignal and OTHERS_MS (lib/live-feed.ts).
"""
import collections
import datetime
import json
import statistics as st
import sys

DAY = 86_400_000
OTHERS_MS = 15 * 60_000
ADD = {"holders200", "others2", "dev", "form7d", "liq", "age60"}


def rows(path):
    with open(path) as f:
        for line in f:
            try:
                yield json.loads(line)
            except ValueError:
                continue


def main():
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    add = set(next((a[6:].split(",") for a in sys.argv[1:] if a.startswith("--add=")), []))
    assert add <= ADD, f"unknown --add: {add - ADD}"
    fast = "--fast" in sys.argv
    since = int(datetime.datetime.fromisoformat(args[0]).replace(tzinfo=datetime.timezone.utc).timestamp() * 1000) if args else 0
    pc = []
    for r in rows("data/auto.jsonl"):
        if r.get("kind") == "paperCopy" and r.get("pct") is not None and r.get("holdSec") is not None:
            r["in"] = r["at"] - r["holdSec"] * 1000
            r["p"] = max(-100, min(r["pct"], 300))  # one 50x runner must not carry a bucket
            pc.append(r)
    facts = {(r.get("wallet"), r.get("mint")): (r["facts"], r["ts"]) for r in rows("data/gmgn.jsonl") if r.get("facts")}
    by_mint = collections.defaultdict(list)
    closed = collections.defaultdict(list)
    for r in pc:
        by_mint[r["mint"]].append(r)
        closed[r["wallet"]].append((r["at"], r["p"]))
    out = collections.defaultdict(list)
    for r in pc:
        if r["in"] < since:
            continue
        s = 0
        day = [p for at, p in closed[r["wallet"]] if r["in"] - DAY <= at < r["in"]]
        if len(day) >= 5:
            m = st.mean(day)
            s += 1 if m > 5 else -1 if m < -5 else 0
        elif "form7d" in add:
            week = [p for at, p in closed[r["wallet"]] if r["in"] - 7 * DAY <= at < r["in"]]
            if len(week) >= 10 and st.mean(week) < -5:
                s -= 1
        others = len({x["wallet"] for x in by_mint[r["mint"]] if x["wallet"] != r["wallet"] and 0 < r["in"] - x["in"] <= OTHERS_MS})
        s += 1 if others else 0
        if "others2" in add and others >= 2:
            s += 1
        fx = facts.get((r["wallet"], r["mint"]))
        if fx:
            f, ts = fx
            if (f.get("progress") or 0) >= 0.99:
                s += 1
            h = f.get("holders")
            if h is not None and h < 50:
                s -= 1
            if "holders200" in add and h is not None and 200 <= h < 1000:
                s += 1
            if "dev" in add and f.get("devStatus") == "creator_close":
                s += 1
            if "liq" in add and (f.get("liqUsd") or 0) >= 10_000:
                s += 1
            if not fast:
                if (f.get("smartDegens") or 0) >= 1:
                    s += 1
                if f.get("createdAt") and ts - f["createdAt"] < 120_000:
                    s -= 1
                if "age60" in add and f.get("createdAt") and ts - f["createdAt"] >= 3_600_000:
                    s += 1
                if f.get("sniperPct") is not None and f["sniperPct"] >= 10:
                    s -= 1
        out[max(-2, min(2, s))].append(r)
    picked = sorted((r for rs in out.values() for r in rs), key=lambda r: r["in"])
    mid = picked[len(picked) // 2]["in"] if picked else 0
    for name, keep in (("all", lambda r: True), ("half 1", lambda r: r["in"] < mid), ("half 2", lambda r: r["in"] >= mid)):
        print(name)
        for score in sorted(out):
            ps = [r["p"] for r in out[score] if keep(r)]
            if ps:
                print(f"  score {score:+d}: n={len(ps):5} mean={st.mean(ps):6.1f}% median={st.median(ps):6.1f}% won={sum(p > 0 for p in ps) / len(ps):.0%}")


if __name__ == "__main__":
    main()
