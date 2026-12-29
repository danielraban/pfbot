"""Which GMGN coin facts went with winning or losing copies.

    python3 scripts/replay-gmgn.py           # report on data/gmgn.jsonl + data/auto.jsonl
    python3 scripts/replay-gmgn.py --check   # run the built-in self-check

data/gmgn.jsonl has one row per copied coin (facts fetched just after the copy). Outcomes come from
data/auto.jsonl: real copies by mint (landed exits' pnlSol summed, as % of what the buys spent),
paper copies by wallet + mint (their pct). Each numeric fact is split in thirds by value; each third
shows count, win rate and average result. Small counts mean nothing: wait for 30+ per third.
"""

import json
import sys
from collections import defaultdict

NUMERIC = ["holders", "top10Pct", "imageDup", "buys1h", "sells1h", "liqUsd", "progress",
           "sniperPct", "bundlerPct", "ratPct", "freshPct", "smartDegens", "ageMin"]


def read(path):
    try:
        with open(path) as f:
            return [json.loads(line) for line in f if line.strip()]
    except FileNotFoundError:
        return []


def outcomes(auto_rows):
    """(real: mint -> [(buy at, % result)] one per copy buy cycle, paper: (wallet, mint) -> [(at, pct)]).

    A cycle is a copy buy and every exit row of that coin with a pnlSol (quote-booked trims too)
    until the coin's next buy. A cycle with a non-copy buy of the same coin is left out.
    """
    buys = defaultdict(list)
    for r in auto_rows:
        if r.get("kind") == "buy" and r.get("ok") and r.get("spentSol"):
            buys[r["mint"]].append((r["at"], r.get("rule") == "copy", r["spentSol"]))
    exits = defaultdict(list)
    for r in auto_rows:
        if "kind" not in r and r.get("pnlSol") is not None and r.get("mint") in buys:
            exits[r["mint"]].append((r["at"], r["pnlSol"]))
    real = defaultdict(list)
    for mint, bs in buys.items():
        bs.sort()
        for n, (at, copy, spent) in enumerate(bs):
            if not copy:
                continue
            until = bs[n + 1][0] if n + 1 < len(bs) else float("inf")
            got = [pnl for t, pnl in exits[mint] if at <= t < until]
            if got:
                real[mint].append((at, sum(got) / spent * 100))
    paper = defaultdict(list)
    for r in auto_rows:
        if r.get("kind") == "paperCopy":
            paper[(r["wallet"], r["mint"])].append((r["at"], r["pct"]))
    for trips in paper.values():
        trips.sort()
    return real, paper


def joined(gmgn_rows, real, paper):
    out = []
    for g in gmgn_rows:
        facts = g.get("facts")
        if not facts:
            continue
        if g.get("paper"):
            # The first round trip that closed after this lookup.
            result = next((pct for at, pct in paper.get((g["wallet"], g["mint"]), []) if at >= g["ts"]), None)
        else:
            # The copy buy this lookup followed: the last one before it.
            result = next((pct for at, pct in reversed(real.get(g["mint"], [])) if at <= g["ts"]), None)
        if result is None:
            continue
        facts = dict(facts)
        if facts.get("createdAt") is not None:
            facts["ageMin"] = (g["ts"] - facts["createdAt"]) / 60000
        out.append((facts, result, g.get("paper", False)))
    return out


def thirds(rows, key):
    vals = sorted(((f[key], r) for f, r, _ in rows if f.get(key) is not None), key=lambda t: t[0])
    if len(vals) < 3:
        return []
    n = len(vals)
    cuts, start = [], 0
    for target in (n // 3, 2 * n // 3, n):
        end = max(target, start)
        while 0 < end < n and vals[end][0] == vals[end - 1][0]:
            end += 1
        if end > start:
            cuts.append(vals[start:end])
            start = end
    return [(c[0][0], c[-1][0], len(c), sum(r > 0 for _, r in c) / len(c) * 100, sum(r for _, r in c) / len(c)) for c in cuts if c]


def report(rows):
    print(f"{len(rows)} copies with facts and an outcome ({sum(p for *_, p in rows)} paper)\n")
    for key in NUMERIC:
        parts = thirds(rows, key)
        if not parts:
            continue
        print(key)
        for lo, hi, n, win, avg in parts:
            print(f"  {lo:>10.4g} .. {hi:<10.4g} n={n:<4} win {win:5.1f}%  avg {avg:+6.2f}%")
    by = defaultdict(list)
    for f, r, _ in rows:
        by[f.get("devStatus")].append(r)
    if by:
        print("devStatus")
    for status, rs in sorted(by.items(), key=lambda kv: -len(kv[1])):
        print(f"  {str(status):<22} n={len(rs):<4} win {sum(r > 0 for r in rs) / len(rs) * 100:5.1f}%  avg {sum(rs) / len(rs):+6.2f}%")


def check():
    auto_rows = [
        {"kind": "buy", "rule": "copy", "ok": True, "mint": "A", "spentSol": 0.25, "at": 100},
        {"mint": "A", "ok": True, "pnlSol": 0.05, "reason": "copy trim", "at": 200},
        {"mint": "A", "ok": False, "pnlSol": -0.025, "reason": "copy trim", "at": 300},  # booked from its quote
        {"mint": "A", "ok": False, "pnlSol": None, "at": 350},
        {"kind": "buy", "rule": "copy", "ok": True, "mint": "A", "spentSol": 0.25, "at": 1000},  # next cycle
        {"mint": "A", "ok": True, "pnlSol": -0.05, "at": 1100},
        {"kind": "buy", "rule": "breakout", "ok": True, "mint": "D", "spentSol": 0.25, "at": 5},
        {"mint": "D", "ok": True, "pnlSol": 0.1, "at": 6},
        {"kind": "paperCopy", "wallet": "W", "mint": "B", "pct": -4.0, "at": 5},
        {"kind": "paperCopy", "wallet": "W", "mint": "B", "pct": 9.0, "at": 900},
    ]
    real, paper = outcomes(auto_rows)
    assert [round(p, 6) for _, p in real["A"]] == [10.0, -20.0], real  # two cycles, quote-booked trim counted
    assert "D" not in real  # not a copy
    g = [{"ts": 600120, "mint": "A", "wallet": "X", "paper": False, "facts": {"createdAt": 120, "holders": 10}},
         {"ts": 150, "mint": "A", "wallet": "X", "paper": False, "facts": {"holders": 3}},
         {"ts": 100, "mint": "B", "wallet": "W", "paper": True, "facts": {"holders": 5}},
         {"ts": 0, "mint": "C", "wallet": "W", "paper": False, "error": "429"}]
    rows = joined(g, real, paper)
    assert len(rows) == 3 and rows[0][0]["ageMin"] == 10.0, rows
    assert rows[0][1] == -20.0 and rows[1][1] == 10.0, rows  # each lookup joins its own buy cycle
    assert rows[2][1] == 9.0, rows  # the round trip after the lookup, not the earlier one
    # Ties stay in one bucket whatever their results: four zeros (2 losses, 2 wins), then 5 and 6.
    tied = [({"x": v}, r, False) for v, r in [(0, -10), (0, 10), (0, -10), (0, 10), (5, 1), (6, 1)]]
    t = thirds(tied, "x")
    assert [(lo, hi, n) for lo, hi, n, _, _ in t] == [(0, 0, 4), (5, 6, 2)], t
    assert t[0][3] == 50.0, t
    print("ok")


if __name__ == "__main__":
    if "--check" in sys.argv:
        check()
    else:
        real, paper = outcomes(read("data/auto.jsonl"))
        rows = joined(read("data/gmgn.jsonl"), real, paper)
        report(rows)
