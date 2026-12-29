import assert from "node:assert/strict";
import test from "node:test";
import { agentMaxUsd, agentNumber, agentStartsOn, applySwitches, restartMovesReads, switchStates, clearSettingsCache, copyWalletEntries, describeSettings, heliusRpc, trailLoses, settings, walletSeconds } from "./env.ts";

// No desk switches in tests: a data/switches.json on this machine must not change what settings() returns here.
(globalThis as typeof globalThis & { __pfbotSwitches?: { v: number; off: Set<string> } }).__pfbotSwitches = { v: 0, off: new Set() };

const W1 = "BjgKpzvkU52kUWbKNXZjSkfiSoEWx7czcxvXd6wctjk7";
const KEYS = [
  "AUTO_EXIT", "AUTO_BUY", "TAPE_PRICING",
  "SOLANA_RPC_URL", "HELIUS_API_KEY", "COPY_ADD_EXIT", "TIP_LAMPORTS",
  "STOP_LOSS_PCT", "AUTO_MIN_AGE_SEC", "COPY_PAUSE_LOSS_SOL", "COPY_PAUSE_STREAK",
  "COPY_MAX_AGE_MIN", "COPY_MIN_CAP_USD", "COPY_MAX_CAP_USD", "COPY_MIN_AGE_SEC", "GMGN_SHADOW", "GMGN_API_KEY", "GMGN_MAX_PER_DAY", "BLOCK_MINTS", "COPY_MAX_GAP_PCT", "COPY_TRAIL", "TRAIL_GIVEBACK_PCT", "TIME_STOP_SEC", "MAX_BUY_SOL",
  "TRAIL_START_PCT", "COPY_TRAIL_START_PCT", "COPY_TRAIL_GIVEBACK_PCT", "COPY_TIME_STOP_SEC", "COPY_TIME_STOP_MAX_CAP_USD", "COPY_BIG_CAP_MAX_SEC", "COPY_HOLD_PCT", "COPY_HOLD_GIVEBACK_PCT", "COPY_NAME_WAVE_MIN", "SLIPPAGE_BPS", "COPY_MAX_LATE_MS", "COPY_ADD_SOL",
  "COPY_SIZE_DOWN_AT_USD", "COPY_SIZE_DOWN_PCT", "COPY_LOW_CAP_USD", "COPY_LOW_CAP_SOL",
];

/** settings() under exactly these env vars (the ones above are cleared first), then restored. */
function under(env: Record<string, string>) {
  const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  for (const k of KEYS) delete process.env[k];
  Object.assign(process.env, env);
  clearSettingsCache();
  try {
    return settings();
  } finally {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    clearSettingsCache();
  }
}

test("COPY_MIN_AGE_SEC: 60 s by default, 0 turns it off", () => {
  assert.equal(under({}).copyMinAgeSec, 60);
  assert.equal(under({ COPY_MIN_AGE_SEC: "0" }).copyMinAgeSec, 0);
});

test("COPY_MAX_CAP_USD: off by default, a number when set", () => {
  assert.equal(under({}).copyMaxCapUsd, 0);
  assert.equal(under({ COPY_MAX_CAP_USD: "300000" }).copyMaxCapUsd, 300_000);
  assert.equal(under({ COPY_MAX_CAP_USD: "30000", COPY_MIN_CAP_USD: "50000" }).copyMaxCapUsd, 0, "not above the min: off, not every copy skipped");
  assert.equal(under({ COPY_MAX_CAP_USD: "30000", COPY_MIN_CAP_USD: "50000" }).copyMaxCapIgnored, true);
});

test("trades and the tape share one RPC: SOLANA_RPC_URL first, else Helius from the key", () => {
  assert.equal(under({ SOLANA_RPC_URL: "https://rpc.example", HELIUS_API_KEY: "k" }).rpcUrl, "https://rpc.example");
  assert.equal(under({ HELIUS_API_KEY: "k" }).rpcUrl, heliusRpc("k"));
  assert.equal(under({}).rpcUrl, null);
  assert.equal(heliusRpc("a b"), "https://mainnet.helius-rpc.com/?api-key=a%20b");
});

test("a blank line in .env takes the default, never 0 or nothing", () => {
  const blank = under({ COPY_ADD_EXIT: "", TIP_LAMPORTS: "", STOP_LOSS_PCT: "" });
  assert.deepEqual(blank.copyAddExit, []);
  assert.equal(blank.tipLamports, 1_000_000);
  assert.equal(blank.stopLossPct, 10);
  assert.deepEqual(under({ COPY_ADD_EXIT: "none" }).copyAddExit, [], "none turns add-exits off");
});

test("hold giveback and name wave window: 0 takes the default instead of stopping startup", () => {
  const s = under({ COPY_HOLD_GIVEBACK_PCT: "0", COPY_NAME_WAVE_MIN: "0" });
  assert.equal(s.copyHoldGivebackPct, 50);
  assert.equal(s.copyNameWaveMin, 60);
  assert.equal(under({ COPY_HOLD_GIVEBACK_PCT: "95" }).copyHoldGivebackPct, 50);
  assert.equal(under({ COPY_HOLD_GIVEBACK_PCT: "0.5" }).copyHoldGivebackPct, 50);
  assert.equal(under({ COPY_HOLD_GIVEBACK_PCT: "30" }).copyHoldGivebackPct, 30);
  assert.equal(under({ COPY_STOP_LOSS_PCT: " " }).copyStopLossPct, 35, "spaces take the default, not 0");
  assert.equal(under({ COPY_HOLD_GIVEBACK_PCT: "-5" }).copyHoldGivebackPct, 50);
  assert.throws(() => under({ COPY_HOLD_GIVEBACK_PCT: "3O" }), /COPY_HOLD_GIVEBACK_PCT/, "a typo stops startup with its name");
  assert.throws(() => under({ TRAIL_START_PCT: "3O" }), /TRAIL_START_PCT/, "not 0: that arms the trail at entry");
  assert.equal(under({ SLIPPAGE_BPS: "  ", TIP_LAMPORTS: " " }).slippageBps, 500, "spaces are not 0 bps");
});

test("copy pause limits: blank takes the default, 0 turns one off", () => {
  const blank = under({ COPY_PAUSE_LOSS_SOL: "", COPY_PAUSE_STREAK: "" });
  assert.equal(blank.copyPauseLossSol, 0.3);
  assert.equal(blank.copyPauseStreak, 5);
  const off = under({ COPY_PAUSE_LOSS_SOL: "0", COPY_PAUSE_STREAK: "0" });
  assert.equal(off.copyPauseLossSol, 0);
  assert.equal(off.copyPauseStreak, 0);
  assert.equal(blank.copyMaxAgeMin, 60);
  assert.equal(blank.copyMaxGapPct, 15);
  assert.equal(blank.copyTrail, true);
  assert.equal(under({ COPY_TRAIL: "0" }).copyTrail, false);
  assert.equal(under({ COPY_MAX_GAP_PCT: "0" }).copyMaxGapPct, 0);
  assert.equal(under({ GMGN_MAX_PER_DAY: "" }).gmgnMaxPerDay, 300);
  assert.equal(under({ GMGN_SHADOW: "0", GMGN_API_KEY: "k" }).gmgnShadow, false);
  assert.equal(under({ GMGN_API_KEY: "k" }).gmgnShadow, true);
  assert.equal(under({ GMGN_API_KEY: "" }).gmgnShadow, false);
  assert.deepEqual(under({ BLOCK_MINTS: " a, b c " }).blockMints, ["a", "b", "c"]);
  assert.deepEqual(under({}).blockMints, []);
  assert.equal(under({ COPY_MAX_AGE_MIN: "0" }).copyMaxAgeMin, 0);
  assert.equal(under({}).copyMinCapUsd, 0);
  assert.equal(under({ COPY_MIN_CAP_USD: "8000" }).copyMinCapUsd, 8000);
  assert.throws(() => under({ COPY_PAUSE_LOSS_SOL: "0,3" }), /COPY_PAUSE_LOSS_SOL must be a number/, "a typo must not turn the limit off");
});

test("COPY_WALLET entries: the address out of a label, quotes or a profile link", () => {
  assert.deepEqual(copyWalletEntries(`w1:${W1}, "${W1}" https://pump.fun/profile/${W1}`), [W1]);
  assert.deepEqual(copyWalletEntries("not-a-wallet"), ["not-a-wallet"], "kept as typed, so startup reports it");
  assert.deepEqual(copyWalletEntries(" , "), []);
});

test(".env.example is what the catalog builds (its comments go stale otherwise)", async () => {
  const { spawnSync } = await import("node:child_process");
  const { mkdtempSync, readFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "env-example-"));
  try {
    const built = join(dir, ".env.example");
    const run = spawnSync(process.execPath, ["scripts/organize-env.mjs", "--example", "--file", built], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    // Comments and defaults only, no values: safe to print.
    assert.equal(readFileSync(".env.example", "utf8"), readFileSync(built, "utf8"), "run: node scripts/organize-env.mjs --example");
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("every setting the code reads is in scripts/env-catalog.mjs (the .env layout), and nothing extra", async () => {
  const { readFileSync, readdirSync } = await import("node:fs");
  const { SECTIONS, OBSOLETE } = (await import("../scripts/env-catalog.mjs")) as { SECTIONS: [string, [string, string, string][]][]; OBSOLETE: Record<string, string> };
  const files = [...readdirSync("lib").filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts")).map((f) => `lib/${f}`), "instrumentation.ts"];
  const read = new Set<string>();
  for (const f of files) {
    const src = readFileSync(f, "utf8");
    for (const m of src.matchAll(/process\.env\.([A-Z][A-Z0-9_]+)/g)) read.add(m[1]!);
    // Settings read through env.ts helpers: num("KEY", ...), positive(...), nonNegative(...), extra(...), cappedSol(...).
    for (const m of src.matchAll(/\b(?:num|positive|nonNegative|extra|cappedSol)\("([A-Z][A-Z0-9_]+)"/g)) read.add(m[1]!);
  }
  for (const k of ["NODE_ENV", "NEXT_RUNTIME", "PATH"]) read.delete(k);
  const known = new Set(SECTIONS.flatMap(([, keys]) => keys.map(([k]) => k)));
  const missing = [...read].filter((k) => !known.has(k) && !(k in OBSOLETE));
  assert.deepEqual(missing, [], `add these to scripts/env-catalog.mjs: ${missing.join(" ")}`);
  const unused = [...known].filter((k) => !read.has(k));
  assert.deepEqual(unused, [], `not read by the code any more (move to OBSOLETE or delete): ${unused.join(" ")}`);
});

test("organize-env --prune drops keys the code does not read, keeps values, writes a backup", async () => {
  const { mkdtempSync, readFileSync, readdirSync, writeFileSync } = await import("node:fs");
  const { spawnSync } = await import("node:child_process");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "pfbot-env-"));
  const file = join(dir, "env");
  writeFileSync(file, "MAX_BUY_SOL=0.6\nGONE_RULE_SOL=1\n");
  const run = spawnSync(process.execPath, ["scripts/organize-env.mjs", "--file", file, "--prune"], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  const out = readFileSync(file, "utf8");
  assert.match(out, /^MAX_BUY_SOL=0\.6$/m);
  assert.doesNotMatch(out, /GONE_RULE_SOL/);
  assert.ok(readdirSync(dir).some((f) => f.startsWith("env.bak-")));
});

test("COPY_WALLET_TIME_STOP: wallet:seconds pairs, bad ones skipped", () => {
  const W = "6WVwxrqFtVC1LGoutVgcZa6r5yCe27dhwC94AdUGYJxV";
  assert.deepEqual(walletSeconds(`${W}:15`), { [W]: 15 });
  assert.deepEqual(walletSeconds(` ${W} : 20 , nonsense, ${W.slice(0, 10)}:5, ${W}:0`), { [W]: 20 });
  assert.deepEqual(walletSeconds(undefined), {});
});

test("copy trail falls back to the main trail; copy time stop and late limit", () => {
  const blank = under({ TRAIL_START_PCT: "10", TRAIL_GIVEBACK_PCT: "20" });
  assert.equal(blank.copyTrailStartPct, 10);
  assert.equal(blank.copyTrailGivebackPct, 20);
  assert.equal(blank.copyTimeStopSec, 0);
  assert.equal(blank.copyMaxLateMs, 1200);
  assert.equal(blank.copyTimeStopMaxCapUsd, 15_000);
  assert.equal(blank.copyBigCapMaxSec, 600);
  const own = under({ TRAIL_START_PCT: "0", COPY_TRAIL_START_PCT: "20", COPY_TRAIL_GIVEBACK_PCT: "10", COPY_TIME_STOP_SEC: "45", COPY_MAX_LATE_MS: "0" });
  assert.equal(own.trailStartPct, 0, "the main trail is untouched");
  assert.equal(own.copyTrailStartPct, 20);
  assert.equal(own.copyTrailGivebackPct, 10);
  assert.equal(own.copyTimeStopSec, 45);
  assert.equal(own.copyMaxLateMs, 0);
});

test("a trail that arms under giveback / (1 - giveback) can sell below entry", () => {
  assert.equal(trailLoses(10, 20), true, "+10% then 20% off the peak is -12%");
  assert.equal(trailLoses(25, 20), false);
  assert.equal(trailLoses(20, 10), false);
  assert.equal(trailLoses(0, 20), false, "trail off");
});

test("agentMaxUsd: 0 is a real budget, bad or unset is $5", () => {
  assert.equal(agentMaxUsd("0"), 0);
  assert.equal(agentMaxUsd("12.5"), 12.5);
  for (const raw of [undefined, "", " ", "abc", "-1"]) assert.equal(agentMaxUsd(raw), 5);
});

test("agentNumber: blank takes the default, 0 stays 0", () => {
  assert.equal(agentNumber("", 15), 15, "AGENT_TICK_MIN= left blank is 15, not off");
  assert.equal(agentNumber(undefined, 8), 8);
  assert.equal(agentNumber("0", 15), 0);
  assert.equal(agentNumber("20", 15), 20);
});

test("agentStartsOn: AGENT_ON=0 beats the saved switch", () => {
  assert.equal(agentStartsOn("0", true), false);
  assert.equal(agentStartsOn(undefined, false), false);
  assert.equal(agentStartsOn("1", true), true);
  assert.equal(agentStartsOn(undefined, undefined), true);
});

test("away mode: copy exits over .env while on, and .env's back when off", () => {
  // The global, not setSwitch: that would write this machine's data/switches.json.
  const { off } = (globalThis as typeof globalThis & { __pfbotSwitches: { off: Set<string> } }).__pfbotSwitches;
  const env = { ...under({}), copyStopLossPct: 100 };
  assert.equal(switchStates().find((w) => w.key === "away")!.off, true);
  off.add("away");
  const on = applySwitches(env);
  assert.equal(switchStates().find((w) => w.key === "away")!.off, false);
  off.delete("away");
  assert.equal(on.copyStopLossPct, 35);
  assert.equal(on.copyTakeProfitPct, 200);
  assert.equal(on.stopLossPct, env.stopLossPct);
  assert.equal(applySwitches(env).copyStopLossPct, 100);
  assert.equal(applySwitches(env).copyTakeProfitPct, env.copyTakeProfitPct);
});

test("copy trail and take profit switches: each flips .env, and away mode wins", () => {
  const { off } = (globalThis as typeof globalThis & { __pfbotSwitches: { off: Set<string> } }).__pfbotSwitches;
  const bare = { ...under({}), copyTrail: false, copyTakeProfitPct: 0 };
  const set = { ...under({}), copyTrail: true, copyTakeProfitPct: 150 };
  off.add("copyTrail");
  off.add("copyTakeProfit");
  const flippedBare = applySwitches(bare);
  const flippedSet = applySwitches(set);
  off.add("away");
  const away = applySwitches(set);
  off.clear();
  assert.equal(flippedBare.copyTrail, true);
  assert.equal(flippedBare.copyTakeProfitPct, 200);
  assert.equal(flippedSet.copyTrail, false);
  assert.equal(flippedSet.copyTakeProfitPct, 0);
  assert.equal(away.copyTakeProfitPct, 200);
});

test("copy add size: COPY_ADD_SOL, unset = AUTO_BUY_SOL (0)", () => {
  assert.equal(under({ COPY_ADD_SOL: "1" }).copyAddSol, 1);
  assert.equal(under({}).copyAddSol, 0);
});

test("a closed legacy HELIUS_SENDER_URL goes to mainnet /fast when HELIUS_API_KEY is set", () => {
  const saved = { u: process.env.HELIUS_SENDER_URL, k: process.env.HELIUS_API_KEY };
  try {
    process.env.HELIUS_SENDER_URL = "http://lon-sender.helius-rpc.com/fast";
    process.env.HELIUS_API_KEY = "k";
    clearSettingsCache();
    assert.equal(settings().senderUrl, "https://mainnet.helius-rpc.com/fast");
    process.env.HELIUS_SENDER_URL = "https://relay.example/fast";
    clearSettingsCache();
    assert.equal(settings().senderUrl, "https://relay.example/fast", "a custom relay stays");
  } finally {
    for (const [k, v] of [["HELIUS_SENDER_URL", saved.u], ["HELIUS_API_KEY", saved.k]]) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    clearSettingsCache();
  }
});

test("RPC reads follow the boot Sender choice, sends follow the live one", () => {
  const g = globalThis as typeof globalThis & { __pfbotSwitches?: { v: number; off: Set<string>; region?: string | null; bootRegion?: string | null; saved?: string | null } };
  const savedSw = g.__pfbotSwitches;
  const saved = { k: process.env.HELIUS_API_KEY, r: process.env.SOLANA_RPC_URL, t: process.env.TRADE_RPC_URL, u: process.env.HELIUS_SENDER_URL };
  try {
    process.env.HELIUS_API_KEY = "k";
    delete process.env.SOLANA_RPC_URL;
    delete process.env.TRADE_RPC_URL;
    delete process.env.HELIUS_SENDER_URL;
    g.__pfbotSwitches = { v: 1000, off: new Set(), region: "mainnet", bootRegion: "gatekeeper" };
    clearSettingsCache();
    assert.equal(settings().senderUrl, "https://mainnet.helius-rpc.com/fast");
    assert.equal(settings().rpcUrl, "https://beta.helius-rpc.com/?api-key=k");
    assert.equal(settings().tradeRpcUrl, "https://beta.helius-rpc.com/?api-key=k");
    g.__pfbotSwitches = { v: 1001, off: new Set(), region: "gatekeeper", bootRegion: null };
    clearSettingsCache();
    assert.equal(settings().senderUrl, "https://beta.helius-rpc.com/fast");
    assert.equal(settings().rpcUrl, "https://mainnet.helius-rpc.com/?api-key=k", "a mid-session pick moves no reads");
    assert.equal(settings().tradeRpcUrl, "https://mainnet.helius-rpc.com/?api-key=k");
    // No desk choice, .env Sender already on Gatekeeper: reads go there too.
    g.__pfbotSwitches = { v: 1002, off: new Set(), region: null, bootRegion: null };
    for (const u of ["https://beta.helius-rpc.com/fast", "https://beta.helius-rpc.com?api-key=x", "https://BETA.helius-rpc.com"]) {
      process.env.HELIUS_SENDER_URL = u;
      clearSettingsCache();
      assert.equal(settings().rpcUrl, "https://beta.helius-rpc.com/?api-key=k", u);
      assert.equal(settings().tradeRpcUrl, "https://beta.helius-rpc.com/?api-key=k", u);
    }
    process.env.HELIUS_SENDER_URL = "https://relay.example/?r=//beta.helius-rpc.com/";
    clearSettingsCache();
    assert.equal(settings().rpcUrl, "https://mainnet.helius-rpc.com/?api-key=k", "beta only in a query string is not Gatekeeper");
    // Restart note: only when the saved choice would boot reads onto another host.
    delete process.env.HELIUS_SENDER_URL;
    const sw = (region: string | null, bootRegion: string | null, saved: string | null, v: number) => {
      g.__pfbotSwitches = { v, off: new Set(), region, bootRegion, saved } as typeof g.__pfbotSwitches;
      clearSettingsCache();
      return restartMovesReads();
    };
    assert.equal(sw("mainnet", "gatekeeper", "mainnet", 1003), true, "switched off Gatekeeper");
    assert.equal(sw("gatekeeper", null, "gatekeeper", 1004), true, "switched onto Gatekeeper");
    assert.equal(sw("gatekeeper", null, null, 1005), false, "save failed: a restart boots the old choice");
    assert.equal(sw("mainnet", null, "mainnet", 1006), false, "mainnet reads were already there");
    process.env.SOLANA_RPC_URL = "https://rpc.example/";
    process.env.TRADE_RPC_URL = "https://mainnet.helius-rpc.com/?api-key=k";
    assert.equal(sw("gatekeeper", null, "gatekeeper", 1007), true, "a Helius TRADE_RPC_URL moves");
    process.env.TRADE_RPC_URL = "https://trade.example/";
    assert.equal(sw("gatekeeper", null, "gatekeeper", 1008), false, "no Helius read URL: nothing moves");
    // No HELIUS_API_KEY (key only inside SOLANA_RPC_URL): reads never move, so no note.
    delete process.env.HELIUS_API_KEY;
    delete process.env.TRADE_RPC_URL;
    process.env.SOLANA_RPC_URL = "https://mainnet.helius-rpc.com/?api-key=x";
    process.env.HELIUS_SENDER_URL = "https://beta.helius-rpc.com/fast";
    assert.equal(sw(null, null, null, 1009), false, "no HELIUS_API_KEY");
  } finally {
    g.__pfbotSwitches = savedSw;
    for (const [k, v] of [["HELIUS_API_KEY", saved.k], ["SOLANA_RPC_URL", saved.r], ["TRADE_RPC_URL", saved.t], ["HELIUS_SENDER_URL", saved.u]]) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    clearSettingsCache();
  }
});
