// Is this coin the first under its ticker, or a copy of an older one? Pure: one GMGN `market search` body for the
// ticker in, a label and the coins it was judged against out. It never says "real": the first of a name can still be a rug.
import { siteOf } from "./coin-site.ts";
import { span } from "./format.ts";

export type Rival = {
  address: string;
  name: string;
  /** How long before this coin it launched, ms. */
  olderMs: number;
  holders: number;
  capUsd: number | null;
  sameX: boolean;
  sameSite: boolean;
};
export type NameLabel = "vamp" | "reused" | "first" | "unknown";
export type SameName = {
  label: NameLabel;
  /** Why, in words; for "unknown", what went wrong. */
  why: string;
  /** Older coins under the ticker that count, the most telling first. */
  rivals: Rival[];
  /** A newer coin under the ticker with over twice this one's holders and a bigger cap (a $4k coin had 36,744 airdropped holders): the market may have moved to it. */
  leader: { address: string; holders: number; capUsd: number | null } | null;
  /** Same-ticker coins launched after this one (its copies, if it is the original). */
  newer: number;
  /** The X account it links (no @), or that its X link is not an account: a post, a search, a community. */
  x: { account: string | null; linked: boolean };
  website: string | null;
  /** This coin's cap when checked. */
  capUsd: number | null;
};

/** An older coin with this many holders counts. A fresh coin's rival is small too: then it must match this coin's own count. */
const RIVAL_HOLDERS = 100;
const FRESH_RIVAL_HOLDERS = 20;
/** A coin launched this soon after a bigger one of its name rides on it; a much older one may be unrelated. */
const RECENT_MS = 7 * 24 * 60 * 60_000;
const BIG_CAP_USD = 100_000;
/** A cap over next to no liquidity is not a real price. */
const BIG_CAP_LIQ_USD = 5_000;
/** A shared X account or site points at the older coin only if that coin is not tiny beside this one (a squatter). */
const SHARED_PART = 0.5;
export const RIVALS_SHOWN = 5;

/** A ticker as compared: letters and digits of any script ("$UBC" = "ubc", Chinese kept), or the text itself (an emoji). */
export function tickerKey(symbol: unknown): string {
  if (typeof symbol !== "string") return "";
  const text = symbol.normalize("NFKC").trim().toLowerCase();
  return text.replace(/[^\p{L}\p{N}]/gu, "") || text;
}

/** X pages that are not an account. */
const X_PAGES = new Set(["i", "search", "home", "explore", "hashtag", "intent", "share"]);

/** The X account a coin links, lower case. A post, search or community link gives none: it is someone else's page. */
export function xAccount(link: unknown): { account: string | null; linked: boolean } {
  if (typeof link !== "string" || !link.trim()) return { account: null, linked: false };
  const path = link.trim().replace(/^(https?:\/\/)?(www\.|mobile\.)?(x|twitter)\.com\//i, "").replace(/^@/, "").split(/[?#]/)[0]!;
  const parts = path.split("/").filter(Boolean);
  const account = parts.length === 1 && /^\w{1,15}$/.test(parts[0]!) && !X_PAGES.has(parts[0]!.toLowerCase()) ? parts[0]!.toLowerCase() : null;
  return { account, linked: true };
}

type Found = { address?: unknown; name?: unknown; symbol?: unknown; creation_timestamp?: unknown; holder_count?: unknown; mcp?: unknown; liquidity?: unknown; token_link?: { twitter_username?: unknown; website?: unknown } };

const number = (v: unknown) => (v == null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
const sameAddress = (a: string, b: string) => (a.startsWith("0x") ? a.toLowerCase() === b.toLowerCase() : a === b);

export const unknownName = (why: string): SameName => ({ label: "unknown", why, rivals: [], leader: null, newer: 0, x: { account: null, linked: false }, website: null, capUsd: null });

export function sameName(search: unknown, address: string): SameName {
  const body = (search && typeof search === "object" && "data" in search ? (search as { data: unknown }).data : search) as { coins?: unknown } | null;
  if (!Array.isArray(body?.coins)) return unknownName("GMGN gave no list");
  const coins = (body.coins as Found[]).filter((c) => typeof c?.address === "string");
  const me = coins.find((c) => sameAddress(c.address as string, address));
  const born = number(me?.creation_timestamp);
  if (!me) return unknownName("GMGN does not list this coin yet");
  // 0 is GMGN's "unknown", not 1970.
  if (!born) return unknownName("GMGN has no launch time for this coin");
  const mine = number(me.holder_count) ?? 0;
  const x = xAccount(me.token_link?.twitter_username);
  const site = siteOf(me.token_link?.website)?.host ?? null;
  const website = typeof me.token_link?.website === "string" && me.token_link.website.trim() ? me.token_link.website.trim() : null;
  const key = tickerKey(me.symbol);
  const older: (Rival & { liquidity: number })[] = [];
  let newer = 0;
  let undated = false;
  let leader: SameName["leader"] = null;
  for (const c of coins) {
    const at = number(c.creation_timestamp);
    if (c === me || tickerKey(c.symbol) !== key) continue;
    if (!at) {
      const held = number(c.holder_count) ?? 0;
      undated ||= held >= RIVAL_HOLDERS && held > mine;
      continue;
    }
    if (at >= born) {
      newer++;
      const held = number(c.holder_count) ?? 0;
      if (at > born && held >= RIVAL_HOLDERS && held > mine * 2 && (number(c.mcp) ?? 0) > (number(me.mcp) ?? 0) && held > (leader?.holders ?? 0)) leader = { address: c.address as string, holders: held, capUsd: number(c.mcp) };
      continue;
    }
    const holders = number(c.holder_count) ?? 0;
    if (holders < RIVAL_HOLDERS && !(holders >= FRESH_RIVAL_HOLDERS && holders >= mine)) continue;
    older.push({
      address: c.address as string,
      name: typeof c.name === "string" && c.name.trim() ? c.name.trim().slice(0, 40) : String(c.symbol).slice(0, 40),
      olderMs: (born - at) * 1000,
      holders,
      capUsd: number(c.mcp),
      sameX: x.account != null && xAccount(c.token_link?.twitter_username).account === x.account,
      sameSite: site != null && siteOf(c.token_link?.website)?.host === site,
      liquidity: number(c.liquidity) ?? 0,
    });
  }
  const base = { leader, newer, x, website, capUsd: number(me.mcp) };
  // Perhaps the original: never "first" beside it.
  if (older.length === 0 && undated) return { ...base, label: "unknown", why: "a bigger coin has this ticker, and GMGN has no launch time for it", rivals: [] };
  if (older.length === 0) return { ...base, label: "first", why: newer > 0 ? `${newer} newer coin${newer > 1 ? "s" : ""} under this ticker` : "no other coin under this ticker", rivals: [] };

  const shared = (r: Rival) => (r.sameX || r.sameSite) && r.holders >= mine * SHARED_PART;
  const recent = (r: Rival) => r.olderMs <= RECENT_MS && r.holders > mine;
  const myCap = number(me.mcp) ?? 0;
  const big = (r: Rival & { liquidity: number }) => (r.capUsd ?? 0) >= BIG_CAP_USD && r.capUsd! > myCap && r.liquidity >= BIG_CAP_LIQ_USD && r.holders > mine;
  const weight = (r: Rival & { liquidity: number }) => (shared(r) ? 4 : 0) + (recent(r) ? 2 : 0) + (big(r) ? 1 : 0);
  older.sort((a, b) => weight(b) - weight(a) || b.holders - a.holders);
  const top = older[0]!;
  const vamp = weight(top) > 0;
  const tie = top.sameX && shared(top) ? "same X account as an older coin" : top.sameSite && shared(top) ? "same website as an older coin" : "older coin with this name";
  return {
    ...base,
    label: vamp ? "vamp" : "reused",
    why: `${tie}: ${span(top.olderMs)} older, ${top.holders.toLocaleString("en-US")} holders`,
    rivals: older.slice(0, RIVALS_SHOWN).map(({ liquidity: _, ...r }) => r),
  };
}

/** The X account's earlier names from `token info`, newest first; its present one left out. */
export function oldNames(info: unknown): string[] {
  const list = ((info as { dev?: { twitter_name_change_history?: unknown } } | null)?.dev?.twitter_name_change_history ?? []) as { twitter_username?: unknown; rename_timestamp?: unknown }[];
  if (!Array.isArray(list)) return [];
  const names = [...list]
    .sort((a, b) => Number(b?.rename_timestamp) - Number(a?.rename_timestamp))
    .flatMap((r) => (typeof r?.twitter_username === "string" && /^\w{1,15}$/.test(r.twitter_username) ? [r.twitter_username] : []));
  return names.filter((n, i) => i > 0 && n.toLowerCase() !== names[0]!.toLowerCase() && names.findIndex((m) => m.toLowerCase() === n.toLowerCase()) === i);
}

/** What the coin's site shows: this address, an older rival's, both or neither. Other addresses are ignored (one real site had 37). */
export type SiteSays = "this" | "rival" | "both" | "none";

export function siteSays(page: string, address: string, rivals: Pick<Rival, "address">[]): SiteSays {
  const lower = page.toLowerCase();
  const has = (a: string) => (a.startsWith("0x") ? lower.includes(a.toLowerCase()) : page.includes(a));
  const mine = has(address);
  const theirs = rivals.some((r) => has(r.address));
  return mine ? (theirs ? "both" : "this") : theirs ? "rival" : "none";
}

/** The label once the site is read: a site naming only the older coin makes a vamp; a shared site naming only this one clears that tie. */
export function withSite(s: SameName, says: SiteSays): SameName {
  if (says === "rival") return { ...s, label: "vamp", why: "its own website lists an older coin's address, not this one" };
  const top = s.rivals[0];
  if (says === "this" && s.label === "vamp" && top?.sameSite) return { ...s, label: "reused", why: "an older coin links the same website, but the site lists this address" };
  return s;
}
