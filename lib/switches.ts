import { readFileSync } from "node:fs";
import { saveFile } from "./save-file.ts";
import { isSenderRegion, type SenderRegion } from "./sender-url.ts";

// Desk switches: turn a rule off from the Settings tab, no restart. A switch only turns things off: on means "as .env
// says", so the desk can never start a rule or a size .env did not set. Saved to data/switches.json, kept on restart.
// The exceptions are copy exits. Away mode: off = as .env says, on = fixed exits over copies. Copy trail and take profit
// can go either way from .env. For all three a key in the saved list means "not as .env says".
const FILE = "data/switches.json";

export const SWITCHES = [
  { key: "buying", label: "All auto buying", env: "AUTO_BUY", note: "Every copy stops buying. Exits on open positions keep running" },
  { key: "copyAdds", label: "Copy adds", env: "COPY_ADD_PCT", note: "Our own adds to a running copy" },
  { key: "copyTrail", label: "Copy trailing stop", env: "COPY_TRAIL", note: "Open copies too. Held coins (Hold, free trim) too: off, they keep only the stop loss and copy take profit. Otherwise does nothing while copy take profit or away mode is on" },
  { key: "copyTakeProfit", label: "Copy take profit", env: "COPY_TAKE_PROFIT_PCT", note: "Open copies too. .env's %, or +200% if .env has none. Away mode keeps it on" },
  { key: "away", label: "Away mode", env: "COPY_STOP_LOSS_PCT, COPY_TAKE_PROFIT_PCT", note: "Copies sell at -35% or +200%, open ones too, over .env. Held copies keep their hold rules. Off = as .env says" },
] as const;

/** Away mode's copy exits. */
export const AWAY = { stopLossPct: 35, takeProfitPct: 200 };

export type SwitchKey = (typeof SWITCHES)[number]["key"];

/** region: Helius Sender region picked on the Settings tab (null = HELIUS_SENDER_URL as .env has it). */
/** bootRegion: the choice at process start. Reads follow it only, so every connection (made once, lazily) uses one host. */
/** saved: the choice in data/switches.json, which the next restart boots with (differs from region when a save failed). */
type State = { v: number; off: Set<string>; region?: SenderRegion | null; bootRegion?: SenderRegion | null; saved?: SenderRegion | null };

/** Shared on globalThis: the boot code (the engine) and the routes (the desk's clicks) are bundled apart. */
function state(): State {
  const g = globalThis as typeof globalThis & { __pfbotSwitches?: State };
  if (!g.__pfbotSwitches) {
    let off: string[] = [];
    let region: SenderRegion | null = null;
    try {
      const saved = JSON.parse(readFileSync(FILE, "utf8")) as { off?: unknown; senderRegion?: unknown };
      if (Array.isArray(saved.off)) off = saved.off.filter((k): k is string => SWITCHES.some((s) => s.key === k));
      if (isSenderRegion(saved.senderRegion)) region = saved.senderRegion;
    } catch {
      // no file yet: everything as .env says
    }
    g.__pfbotSwitches = { v: 0, off: new Set(off), region, bootRegion: region, saved: region };
  }
  return g.__pfbotSwitches;
}

/** Bumped on every change, so settings() knows its cached copy is stale. */
export function switchesVersion(): number {
  return state().v;
}

export function switchedOff(key: SwitchKey): boolean {
  return state().off.has(key);
}

/** Turn one switch on or off; defaultOn is what it is with no saved change. Live at once; null, or why it was not saved (still live until a restart). */
export async function setSwitch(key: string, on: boolean, defaultOn = true): Promise<string | null> {
  if (!SWITCHES.some((s) => s.key === key)) return "unknown switch";
  const st = state();
  if (on === defaultOn) st.off.delete(key);
  else st.off.add(key);
  st.v++;
  return save(st);
}

async function save(st: State): Promise<string | null> {
  try {
    await saveFile(FILE, () => JSON.stringify({ off: [...st.off], ...(st.region ? { senderRegion: st.region } : {}) }, null, 1));
  } catch (err) {
    return `in use now, but not saved (lost on restart): ${err instanceof Error ? err.message : String(err)}`;
  }
  st.saved = st.region ?? null;
  return null;
}

/** Sender region picked on the desk, or null for .env's HELIUS_SENDER_URL. */
export function senderRegion(): SenderRegion | null {
  return state().region ?? null;
}

/** The Sender choice when this process started: where RPC reads and websockets go until the next restart. */
export function bootSenderRegion(): SenderRegion | null {
  return state().bootRegion ?? null;
}

/** The Sender choice the next restart boots with: the saved one. */
export function savedSenderRegion(): SenderRegion | null {
  const st = state();
  return st.saved === undefined ? (st.bootRegion ?? null) : st.saved;
}

/** Pick a Sender region (null = back to .env). Live at once; null, or why it was not saved. */
export async function setSenderRegion(region: unknown): Promise<string | null> {
  if (region !== null && !isSenderRegion(region)) return "unknown Sender region";
  const st = state();
  st.region = region;
  st.v++;
  return save(st);
}
