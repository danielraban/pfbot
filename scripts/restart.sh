#!/usr/bin/env bash
# Restart the desk with the current code, in the only safe order: show what is open, type-check and
# audit while it still runs, stop the server, build, start it in the background, wait until it answers.
# Building while it runs broke the live server on 2026-10-22 (next build rewrites .next under it).
#
#   npm run restart          # logs go to logs/server.log
set -uo pipefail
cd "$(dirname "$0")/.."
PORT=3000
URL="http://localhost:$PORT"
# This var would turn Next's advisory check back on, and that check can fail the build after the stop.
unset __NEXT_AGENT_UPGRADE

echo "== open positions (each keeps its rule's exits after the restart)"
curl -s -m 5 -X POST -H "Origin: $URL" -H "sec-fetch-site: same-origin" -H "content-type: application/json" \
  -d '{"action":"auto"}' "$URL/api/trade" | python3 -c '
import json, sys
try:
    d = json.load(sys.stdin)
except Exception:
    print("   desk not answering: nothing to show"); sys.exit()
ps = d.get("positions") or []
print(f"   {len(ps)} open")
for p in ps:
    pct = p.get("pct")
    now = "?" if pct is None else "%+.1f%%" % pct
    sym = p.get("symbol") or "?"
    rule = p.get("rule") or "hand"
    print("   %-12s rule %-7s now %s  peak %s" % (sym, rule, now, p.get("peakPct")))
' || true

echo "== type check (the desk keeps running if this fails)"
# Route types from the last build still name deleted routes; typegen rewrites only .next/types, safe while it runs.
if ! { npx next typegen >/dev/null && npx tsc --noEmit; }; then
  echo "TYPE CHECK FAILED: nothing was stopped. Fix the error, then npm run restart."
  exit 1
fi

# Next's own advisory check is off (next.config.ts), so this is the only warning. It never blocks.
echo "== next advisories"
npm audit --json --fetch-retries=0 --fetch-timeout=10000 2>/dev/null | python3 -c '
import json, sys
try:
    v = json.load(sys.stdin)["vulnerabilities"]
except Exception:
    print("   audit did not answer: unchecked"); sys.exit()
n = v.get("next")
print("   none" if not n else "   WARNING: next has a %s advisory, range %s: upgrade it" % (n.get("severity"), n.get("range")))
' || true

PID=$(lsof -ti "tcp:$PORT" -sTCP:LISTEN 2>/dev/null || true)
if [ -n "$PID" ]; then
  echo "== stopping the desk (pid $PID)"
  kill $PID
  for _ in $(seq 1 20); do lsof -ti "tcp:$PORT" -sTCP:LISTEN >/dev/null 2>&1 || break; sleep 0.5; done
  if lsof -ti "tcp:$PORT" -sTCP:LISTEN >/dev/null 2>&1; then
    echo "DESK DID NOT STOP after 10 s: not building under it. It got SIGTERM, so check it now, then npm run restart."
    exit 1
  fi
fi

echo "== building"
if ! npm run build >/tmp/pfbot-build.log 2>&1; then
  tail -30 /tmp/pfbot-build.log
  echo "BUILD FAILED: the desk is NOT running and open positions have no exits. Fix the error, then npm run restart."
  exit 1
fi

mkdir -p logs
echo "== starting (logs/server.log)"
(nohup npm start >>logs/server.log 2>&1 </dev/null &)
for _ in $(seq 1 60); do
  if curl -s -m 2 -o /dev/null "$URL"; then echo "== desk is up at $URL"; exit 0; fi
  sleep 1
done
tail -20 logs/server.log
echo "STARTED BUT NOT ANSWERING after 60 s: check logs/server.log"
exit 1
