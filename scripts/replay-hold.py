#!/usr/bin/env python3
"""
How long to hold a copy: "from here" table over the recorded copy price paths (data/paths.jsonl, rule copy, bought
and paper, 10 min each). For copies that were at X% after T seconds, how did the rest of the 10 minutes go?

Entry is the first path point at 1 s or later (about when our copy lands). Every pct is against that entry, with gains
capped at +300% so one runner cannot carry a bucket. "Higher" = the price later beat the price at T by 10% or more;
"-50%" = it later fell to half the entry (where the copy stop sits); "end" = pct at the last point, the stop applied.

Score is the feed's signal without the wallet's 24 h form (paths before 2026-12 have no wallet): +1 graduated, +1 a
smart wallet, +1 another watched wallet bought in the 15 min before, -1 under 50 holders, -1 under 2 min old, -1
snipers 10%+. Facts come from data/gmgn.jsonl, the read nearest the path for that coin within 2 min.

Second part: the snipers exit. Copies whose GMGN read said snipers 10%+: sell 1 s after the read against holding.

  python3 -I scripts/replay-hold.py [since YYYY-MM-DD]
"""
import bisect
import collections
import datetime
import json
import statistics as st
import sys

CHECKS = [10, 30, 60, 120, 300]
BANDS = [(-100, -20, "<=-20%"), (-20, 0, "-20..0"), (0, 30, "0..+30"), (30, 100, "+30..+100"), (100, 1e9, ">+100")]
STOP = -50
CAP = 300
OTHERS_MS = 15 * 60_000
MIN_N = 30


def rows(path):
    with open(path) as f:
        for line in f:
            try:
                yield json.loads(line)
            except ValueError:
                pass


def price_at(pts, t):
    """The last point at or before t ms (pts sorted by time)."""
    i = bisect.bisect_right([p[0] for p in pts], t) - 1
    return pts[i][1] if i >= 0 else None


def load(since):
    facts = collections.defaultdict(list)
    for r in rows("data/gmgn.jsonl"):
        if r.get("facts") and r.get("mint"):
            facts[r["mint"]].append((r["ts"], r["facts"]))
    paths = []
    for r in rows("data/paths.jsonl"):
        if r.get("rule") != "copy" or r["at"] < since or len(r.get("points") or []) < 10:
            continue
        pts = sorted(r["points"])
        entry = next((c for t, c in pts if t >= 1000), None)
        if not entry or entry <= 0:
            continue
        r["pts"] = [(t, min(CAP, (c / entry - 1) * 100)) for t, c in pts]
        near = [x for x in facts.get(r["mint"], []) if abs(x[0] - r["at"]) <= 120_000]
        r["facts"] = min(near, key=lambda x: abs(x[0] - r["at"])) if near else None
        paths.append(r)
    paths.sort(key=lambda r: r["at"])
    first = collections.defaultdict(list)
    for r in paths:
        first[r["mint"]].append(r["at"])
    for r in paths:
        s = 1 if any(0 < r["at"] - at <= OTHERS_MS for at in first[r["mint"]]) else 0
        if r["facts"]:
            ts, f = r["facts"]
            s += (f.get("progress") or 0) >= 0.99
            s += (f.get("smartDegens") or 0) >= 1
            s -= f.get("holders") is not None and f["holders"] < 50
            s -= bool(f.get("createdAt")) and ts - f["createdAt"] < 120_000
            s -= f.get("sniperPct") is not None and f["sniperPct"] >= 10
        r["score"] = max(-2, min(2, s))
    return paths


def outcome(pts, t_ms):
    """Price at t, whether it later beat that by 10 points, hit the stop, and the end (stop applied)."""
    now = price_at(pts, t_ms)
    if now is None or now <= STOP:
        return None
    later = [p for t, p in pts if t > t_ms]
    if not later:
        return None
    stopped = min(later) <= STOP
    return now, max(later) >= now + 10, stopped, STOP if stopped else later[-1]


def table(paths, label):
    print(f"\n== {label}: {len(paths)} copy paths ==")
    print(f"{'at':>5} {'now':>10} {'n':>5} {'higher':>7} {'-50%':>5} {'end med':>8} {'end avg':>8}")
    for T in CHECKS:
        for lo, hi, name in BANDS:
            got = [o for o in (outcome(r["pts"], T * 1000) for r in paths) if o and lo < o[0] <= hi]
            if len(got) < MIN_N:
                continue
            ends = [o[3] for o in got]
            print(f"{T:>4}s {name:>10} {len(got):>5} {sum(o[1] for o in got) / len(got):>7.0%} {sum(o[2] for o in got) / len(got):>5.0%} {st.median(ends):>7.1f}% {st.mean(ends):>7.1f}%")


def by_score(paths):
    print("\n== at 30 s, by score (all bands) ==")
    for s in range(-2, 3):
        got = [o for o in (outcome(r["pts"], 30_000) for r in paths if r["score"] == s) if o]
        if len(got) >= MIN_N:
            ends = [o[3] for o in got]
            print(f"score {s:+d}: n={len(got):5} higher={sum(o[1] for o in got) / len(got):.0%} -50%={sum(o[2] for o in got) / len(got):.0%} end med={st.median(ends):6.1f}% avg={st.mean(ends):6.1f}%")


def snipers(paths):
    print("\n== snipers 10%+ exit: sell 1 s after the GMGN read vs hold 10 min (stop -50%) ==")
    halves = [paths[: len(paths) // 2], paths[len(paths) // 2:]]
    for name, part in (("all", paths), ("1st half", halves[0]), ("2nd half", halves[1])):
        sold, held = [], []
        for r in part:
            if not r["facts"] or (r["facts"][1].get("sniperPct") or 0) < 10:
                continue
            t = r["facts"][0] - r["at"] + 1000
            o = outcome(r["pts"], max(t, 1000))
            if not o:
                continue
            sold.append(o[0])
            held.append(o[3])
        if sold:
            print(f"{name:9} n={len(sold):4} sell avg={st.mean(sold):6.1f}% med={st.median(sold):6.1f}%   hold avg={st.mean(held):6.1f}% med={st.median(held):6.1f}%")


def main():
    since = int(datetime.datetime.fromisoformat(sys.argv[1]).replace(tzinfo=datetime.timezone.utc).timestamp() * 1000) if len(sys.argv) > 1 else 0
    paths = load(since)
    table(paths, "all")
    half = len(paths) // 2
    table(paths[:half], "1st half by time")
    table(paths[half:], "2nd half by time")
    by_score(paths)
    snipers(paths)


if __name__ == "__main__":
    main()
