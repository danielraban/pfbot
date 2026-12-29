"""Replay exit settings on recorded price paths (data/paths.jsonl) to see what would have made money.

    python3 scripts/replay-paths.py              # report on your recordings
    python3 scripts/replay-paths.py --check      # run the built-in self-check

Each line in data/paths.jsonl is one coin a buy rule signalled on (bought or not), with its market cap
every ~1 s for 10 minutes. We simulate buying DELAY_S after the signal, paying fees and tip, then
exiting on stop loss / trailing take profit / time stop, and report the average result per setting,
and per rule. Prices only; real fills on thin coins are worse.
"""

import itertools
import json
import sys
from collections import defaultdict

TRADE_SOL = 0.1
TIP_SOL = 0.001          # Helius Sender tip, each way
FEE = 0.0125             # pump.fun fee, each way (about)
DELAY_S = 2.0            # our landing delay after the signal


def simulate(points, sl, trail_start, giveback, time_stop_s, time_min):
    """Return the result in % of the SOL spent, or None if the path has no price after the delay."""
    after = [(t / 1000, cap) for t, cap in points if t / 1000 >= DELAY_S and cap > 0]
    if not after:
        return None
    cost = TRADE_SOL + TIP_SOL
    entry_cap = after[0][1] * (1 + FEE)  # price we effectively pay, fee included
    start_t = after[0][0]
    peak = -1e9
    for t, cap in after:
        value = TRADE_SOL * (cap / entry_cap)  # what the tokens are worth at this cap
        pct = (value / cost - 1) * 100       # same basis as the bot: fees and tip in the entry
        peak = max(peak, pct)
        armed = trail_start > 0 and peak >= trail_start
        exit_now = (
            pct <= -sl
            or (armed and 1 + pct / 100 <= (1 + peak / 100) * (1 - giveback / 100))
            or (not armed and time_stop_s > 0 and t - start_t >= time_stop_s and pct < time_min)
        )
        if exit_now:
            return round((value * (1 - FEE) - TIP_SOL) / cost * 100 - 100, 2)
    t, cap = after[-1]
    value = TRADE_SOL * (cap / entry_cap)
    return round((value * (1 - FEE) - TIP_SOL) / cost * 100 - 100, 2)  # held to the end: sell at the last price


def summary(results):
    xs = [r for r in results if r is not None]
    if not xs:
        return "n=0"
    wins = sum(1 for r in xs if r > 0)
    return f"n={len(xs):3}  avg {sum(xs) / len(xs):+6.1f}%  win {wins}/{len(xs)}  best {max(xs):+.0f}%  worst {min(xs):+.0f}%"


def main(path="data/paths.jsonl"):
    rows = []
    for line in open(path):
        try:
            rows.append(json.loads(line))
        except json.JSONDecodeError:
            continue
    rows = [r for r in rows if len(r.get("points", [])) >= 3]
    print(f"{len(rows)} recorded paths with prices\n")
    if not rows:
        return

    grid = list(itertools.product([10, 20, 35], [0, 30, 50], [20, 30], [0, 60]))
    scored = []
    for sl, ts, gb, tstop in grid:
        if ts == 0 and gb != 20:
            continue  # giveback only matters with trailing on
        res = [simulate(r["points"], sl, ts, gb, tstop, 5) for r in rows]
        xs = [x for x in res if x is not None]
        if xs:
            scored.append((sum(xs) / len(xs), sl, ts, gb, tstop, res))
    scored.sort(key=lambda s: s[0], reverse=True)

    print("Best exit settings, all rules together (avg % per trade after fees):")
    for avg, sl, ts, gb, tstop, res in scored[:6]:
        trail = f"trail +{ts}%/-{gb}%" if ts else "no trail"
        stop = f"time stop {tstop}s" if tstop else "no time stop"
        print(f"  SL -{sl:2}% · {trail:16} · {stop:15} -> {summary(res)}")

    _, sl, ts, gb, tstop, _ = scored[0]
    print(f"\nWith the best setting (SL -{sl}%, trail {ts}/{gb}, time stop {tstop}s):")
    by_rule = defaultdict(list)
    for r in rows:
        by_rule[r.get("rule", "?")].append(simulate(r["points"], sl, ts, gb, tstop, 5))
    for rule, res in sorted(by_rule.items()):
        print(f"  rule {rule:9} {summary(res)}")


def check():
    # Flat path: stop/time stop never fire, sold at the last price; loses fees and tips only.
    flat = [[i * 1000, 100.0] for i in range(0, 120)]
    r = simulate(flat, 10, 0, 20, 0, 5)
    assert -6 < r < -3, r
    # Dump: stop loss fires once the value is 10% down.
    dump = [[i * 1000, 100.0 - i * 2] for i in range(0, 40)]
    assert simulate(dump, 10, 0, 20, 0, 5) <= -10
    # Run to 3x then fall back: the trail keeps most of the run, no trail keeps the fall.
    run = [[i * 1000, 100.0 + i * 10] for i in range(0, 21)] + [[(21 + i) * 1000, 300.0 - i * 10] for i in range(0, 20)]
    with_trail = simulate(run, 35, 30, 20, 0, 5)
    without = simulate(run, 35, 0, 20, 0, 5)
    assert with_trail > 80 and with_trail > without, (with_trail, without)
    # Time stop sells a coin that went nowhere after 60 s.
    assert simulate(flat, 35, 0, 20, 60, 5) < 0
    print("replay self-check ok")


if __name__ == "__main__":
    if "--check" in sys.argv:
        check()
    else:
        main()
