import { appendFile, mkdir } from "node:fs/promises";
import { publicUrl, readPage, siteOf } from "./coin-site";
import { gmgn, gmgnBackoff, gmgnDisplayRoom, gmgnError } from "./gmgn";
import { oldNames, sameName, siteSays, unknownName, withSite, type NameLabel, type SameName, type SiteSays } from "./same-name";

/**
 * The vamp check's reads, for both chains: GMGN's search by ticker (one display call a coin), and for a coin you open
 * also its info (ticker, the X account's old names) and its website's text. Display only: no buy or sell waits on it.
 */

export type NameChain = "sol" | "bsc" | "base";
/** reading: the website read is out. unread: it could not be read. null: the coin links no site of its own. */
export type OpenName = SameName & { at: number; oldNames: string[]; site: SiteSays | "reading" | "unread" | null };
/** What a feed row shows. */
export type RowName = { label: NameLabel; why: string };

/** tries: checks in a row that GMGN answered without settling the label (a coin its search does not list). */
type Kept = { at: number; opened: boolean; name: OpenName; tries: number };
type State = { kept: Map<string, Kept>; opening: Map<string, Promise<OpenName>>; rowBusy: boolean };

// On globalThis: the boot code (BNB rows) and the routes are bundled apart.
const g = globalThis as typeof globalThis & { __pfbotNamesake?: State };
const st: State = (g.__pfbotNamesake ??= { kept: new Map(), opening: new Map(), rowBusy: false });

const LOG = "data/same-name.jsonl";
const OPEN_MS = 10 * 60_000;
const ROW_MS = 60 * 60_000;
/** After an unknown: soon for a coin you are looking at. Doubles with each try, up to the times above: a busy ticker's
 * search may never list the coin, and each try costs one or two of the 20 display calls a minute. */
const OPEN_RETRY_MS = 15_000;
const ROW_RETRY_MS = 2 * 60_000;
const KEPT_MAX = 1_000;

const keyOf = (chain: NameChain, address: string) => `${chain}:${chain === "sol" ? address : address.toLowerCase()}`;
const fresh = (k: Kept | undefined, ms: number, retryMs: number): k is Kept => k != null && Date.now() - k.at < (k.name.label === "unknown" ? Math.min(ms, retryMs * 2 ** Math.max(0, k.tries - 1)) : ms);

/** refused: our budget or a ban stopped the read, so it does not count as a try. */
function keep(chain: NameChain, address: string, opened: boolean, name: OpenName, refused = false): void {
  const key = keyOf(chain, address);
  const before = st.kept.get(key)?.tries ?? 0;
  const tries = name.label !== "unknown" ? 0 : refused ? before : before + 1;
  st.kept.delete(key);
  st.kept.set(key, { at: name.at, opened, name, tries });
  while (st.kept.size > KEPT_MAX) st.kept.delete(st.kept.keys().next().value!);
}

/** For a later replay: did coins marked vamp do worse? Nothing reads it on the desk. */
function log(chain: NameChain, address: string, opened: boolean, n: OpenName): void {
  if (n.label === "unknown") return;
  const row = { at: n.at, chain, address, opened, label: n.label, why: n.why, capUsd: n.capUsd, site: n.site, newer: n.newer, oldNames: n.oldNames.length };
  void mkdir("data", { recursive: true })
    .then(() => appendFile(LOG, `${JSON.stringify(row)}\n`))
    .catch((err) => console.error("same-name log failed:", err instanceof Error ? err.message : err));
}

/** `--query=`: a creator picks the ticker, and one starting with "-" must not read as a flag. */
const search = (chain: NameChain, ticker: string) => gmgn(["market", "search", "--chain", chain, `--query=${ticker.slice(0, 60)}`], "display");
const clean = (v: unknown) => (typeof v === "string" ? v.replace(/\p{C}/gu, "").trim() : "");

const wasRefused = (err: unknown) => ["pause", "budget"].includes(gmgnBackoff(err) ?? "");
const whyFailed = (err: unknown) => {
  const kind = gmgnBackoff(err);
  return kind === "pause" ? "GMGN is limiting our reads, trying again soon" : kind === "budget" ? "this minute's GMGN reads are used up, trying again soon" : gmgnError(err, "GMGN read failed");
};

/** The check for a coin you opened. Returns before its website is read (`site: "reading"`): ask again for that. */
export function openName(chain: NameChain, address: string): Promise<OpenName> {
  const key = keyOf(chain, address);
  const kept = st.kept.get(key);
  // A row's check has no old names and no site: an opened coin gets its own.
  if (kept?.opened && fresh(kept, OPEN_MS, OPEN_RETRY_MS)) return Promise.resolve(kept.name);
  const out = st.opening.get(key);
  if (out) return out;
  const mine = readOpen(chain, address).finally(() => st.opening.delete(key));
  st.opening.set(key, mine);
  return mine;
}

async function readOpen(chain: NameChain, address: string): Promise<OpenName> {
  let name: SameName;
  let names: string[] = [];
  let refused = false;
  try {
    const info = await gmgn(["token", "info", "--chain", chain, "--address", address], "display");
    const ticker = clean((info as { symbol?: unknown } | null)?.symbol);
    names = oldNames(info);
    name = ticker ? sameName(await search(chain, ticker), address) : unknownName("GMGN does not list this coin yet");
  } catch (err) {
    name = unknownName(whyFailed(err));
    refused = wasRefused(err);
  }
  const url = siteOf(name.website) ? publicUrl(name.website!.replace(/^(http:\/\/|(?!https:))/i, "https://")) : null;
  const now: OpenName = { ...name, at: Date.now(), oldNames: names, site: url ? "reading" : null };
  keep(chain, address, true, now, refused);
  if (!url) {
    log(chain, address, true, now);
    return now;
  }
  void readPage(url).then(
    (page): OpenName => {
      const says = siteSays(page, address, name.rivals);
      return { ...now, ...withSite(name, says), site: says };
    },
    (): OpenName => ({ ...now, site: "unread" }),
  ).then((done) => {
    keep(chain, address, true, done, true);
    log(chain, address, true, done);
  });
  return now;
}

/** A row's check, if made: from memory, never waits. */
export function rowName(chain: NameChain, address: string): RowName | null {
  const name = st.kept.get(keyOf(chain, address))?.name;
  return name ? { label: name.label, why: name.why } : null;
}

/**
 * Checks the first of these coins not checked yet (or long ago), only while more than `leave` display calls are left this
 * minute. One at a time across both chains. True when a check was made.
 */
export async function readRowName(chain: NameChain, coins: { address: string; symbol: string | null | undefined }[], leave: number): Promise<boolean> {
  if (st.rowBusy || !gmgnDisplayRoom(leave)) return false;
  const next = coins.find((c) => clean(c.symbol) && !fresh(st.kept.get(keyOf(chain, c.address)), ROW_MS, ROW_RETRY_MS));
  if (!next) return false;
  st.rowBusy = true;
  let refused = false;
  try {
    const name = await search(chain, clean(next.symbol)).then(
      (body) => sameName(body, next.address),
      (err: unknown) => {
        refused = wasRefused(err);
        return unknownName(whyFailed(err));
      },
    );
    const kept = st.kept.get(keyOf(chain, next.address));
    // Opened meanwhile: that check says more.
    if (kept?.opened && fresh(kept, OPEN_MS, OPEN_RETRY_MS)) return true;
    const row: OpenName = { ...name, at: Date.now(), oldNames: [], site: null };
    keep(chain, next.address, false, row, refused);
    log(chain, next.address, false, row);
    return true;
  } finally {
    st.rowBusy = false;
  }
}
