/** A coin's own website, read from the metadata file its creator set at launch, and whether its ending looks like a real
 * project. Display only (the Live feed's chip): unproven, not in rowSignal. scripts/replay-site.mjs tests it. */
import { fetchableUrl } from "./launches.ts";

export type CoinSite = { host: string; kind: "real" | "cheap" };

const REAL_ENDINGS = new Set(["com", "io", "ai", "org", "net", "dev", "app", "co"]);

/** Never the coin's own site: social and link pages, launchpads and chart sites, free hosts, big sites coins borrow. Subdomains count. */
const NOT_OWN = [
  ..."x.com twitter.com t.me telegram.org telegram.me tiktok.com youtube.com youtu.be instagram.com reddit.com redd.it facebook.com threads.net threads.com discord.gg discord.com truthsocial.com twitch.tv kick.com linktr.ee linkedin.com medium.com bitcointalk.org substack.com tumblr.com pinterest.com bsky.app memedepot.com giphy.com tenor.com imgur.com".split(" "),
  ..."pump.fun dexscreener.com dextools.io gmgn.ai axiom.trade birdeye.so solscan.io bags.fm bonk.fun letsbonk.fun raydium.io j7tracker.io coingecko.com coinmarketcap.com".split(" "),
  ..."vercel.app netlify.app pages.dev workers.dev github.io github.com gitlab.com gitbook.io lovable.app replit.app repl.co web.app firebaseapp.com herokuapp.com onrender.com fly.dev railway.app surge.sh glitch.me carrd.co framer.app framer.website framer.ai webflow.io wixsite.com wixstudio.com wordpress.com blogspot.com weebly.com notion.site notion.so bolt.host atoms.dev canva.site myshopify.com itch.io ngrok-free.app ngrok.app ngrok.io ngrok-free.dev streamlit.app run.app azurewebsites.net azurestaticapps.net appspot.com deno.dev val.run codesandbox.io stackblitz.io webcontainer.io bubbleapps.io softr.app typedream.app super.site mystrikingly.com jimdosite.com site123.me ueniweb.com big.cartel.com bigcartel.com gumroad.com beacons.ai bio.link durable.co b12sites.com manus.space emergent.sh v0.app v0.dev github.dev gitlab.io codeberg.page neocities.org tiiny.site tiiny.co godaddysites.com square.site base44.app hf.space huggingface.co ipfs.io mypinata.cloud amazonaws.com cloudfront.net".split(" "),
  ..."google.com goo.gl bit.ly tinyurl.com apple.com microsoft.com amazon.com wikipedia.org fandom.com knowyourmeme.com yahoo.com cnn.com bbc.com bbc.co.uk nytimes.com nypost.com foxnews.com forbes.com bloomberg.com reuters.com cnbc.com theguardian.com dailymail.co.uk washingtonpost.com wsj.com time.com people.com tmz.com businessinsider.com techcrunch.com theverge.com wired.com newsweek.com usatoday.com npr.org apnews.com nbcnews.com cbsnews.com abcnews.go.com coindesk.com cointelegraph.com decrypt.co archive.org spotify.com netflix.com imdb.com openai.com chatgpt.com anthropic.com claude.ai x.ai grok.com tesla.com spacex.com nasa.gov whitehouse.gov polymarket.com kalshi.com gofundme.com change.org ebay.com etsy.com shopify.com opensea.io solana.com".split(" "),
];

/** That also drops the odd coin that links deep into its own site. */
export function siteOf(website: unknown): CoinSite | null {
  if (typeof website !== "string") return null;
  const text = website.trim();
  if (!text || /\s/.test(text)) return null;
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  // An email address reads as a login at its mail host.
  if (url.username || url.password) return null;
  const host = url.hostname.replace(/\.$/, "").replace(/^www\./, "");
  const ending = host.split(".").at(-1)!;
  // A dot and a letters-only ending (xn-- too): not an IP address or a bare word.
  if (!host.includes(".") || !/^(xn--[a-z0-9-]+|[a-z]{2,})$/.test(ending)) return null;
  if (url.pathname.split("/").filter(Boolean).length > 1) return null;
  if (NOT_OWN.some((d) => host === d || host.endsWith(`.${d}`))) return null;
  return { host, kind: REAL_ENDINGS.has(ending) ? "real" : "cheap" };
}

/**
 * A web address safe to read, or null. A coin's creator picks it, so: https on the normal port, a public name only (no IP
 * address, localhost, .local or .internal), no login in it.
 */
export function publicUrl(text: string | null): string | null {
  if (!text || !URL.canParse(text)) return null;
  const url = new URL(text);
  const host = url.hostname.replace(/\.$/, "");
  if (url.protocol !== "https:" || url.port || url.username || url.password) return null;
  // The last label of any IPv4 address is a number (URL turns 127.1 and 0x7f000001 into 127.0.0.1); IPv6 has brackets.
  if (!host.includes(".") || /(^|\.)\d+$/.test(host) || host.startsWith("[")) return null;
  if (/\.(localhost|local|internal|lan|home|arpa)$/.test(host)) return null;
  return url.toString();
}

const PINATA_IPFS = "https://gateway.pinata.cloud/ipfs/";
const IPFS_READ = "https://ipfs.filebase.io/ipfs/";
/** Public IPFS gateways: refused, slow or the one below, so their files are read from IPFS_READ. A launch tool's own gateway is read as given. */
const PUBLIC_IPFS = /^(ipfs\.io|dweb\.link|w3s\.link|cf-ipfs\.com|cloudflare-ipfs\.com|nftstorage\.link|4everland\.io|ipfs\.filebase\.io|.*\.?pinata\.cloud)$/;

/**
 * Where to read a coin's metadata: its own address, and for an IPFS file the shared gateway too (first for public
 * gateways, as a fallback for a launch tool's own: ipfs2.extraction.live's ids are not real IPFS ids). Empty: nowhere safe.
 */
export function metadataUrls(uri: string): { url: string; ipfs: boolean }[] {
  const own = publicUrl(uri.trim());
  const known = publicUrl(fetchableUrl(uri));
  const shared = known?.startsWith(PINATA_IPFS) ? { url: known.replace(PINATA_IPFS, IPFS_READ), ipfs: true } : null;
  const first = own && !(shared && PUBLIC_IPFS.test(new URL(own).hostname)) ? { url: own, ipfs: false } : null;
  return [first, shared].filter((x) => x != null);
}

/** Is this coin's file read through the shared, paced gateway? Callers keep those from holding up the rest. */
export const onSharedIpfs = (uri: string): boolean => metadataUrls(uri)[0]?.ipfs === true;

/** A read the shared gateway kept refusing as too many: worth asking again soon. */
export class BusyError extends Error {}

const READ_TIMEOUT_MS = 5_000;
const READ_MAX_BYTES = 64 * 1024;
const IPFS_GAP_MS = 2_000;
const IPFS_TRIES = 5;
let ipfsNextAt = 0;

/** Waits for this process's next turn on the shared gateway. */
async function ipfsTurn(gapMs: number): Promise<void> {
  const at = Math.max(Date.now(), ipfsNextAt);
  ipfsNextAt = at + gapMs;
  await new Promise((ok) => setTimeout(ok, at - Date.now()));
}

/** Waits until no one holds a turn on the shared gateway: low-priority readers (the Tech tab) go behind the Live feed's. */
export async function ipfsIdle(): Promise<void> {
  while (ipfsNextAt > Date.now()) await new Promise((ok) => setTimeout(ok, ipfsNextAt - Date.now() + 50));
}

/** The coin's site from its metadata file. Throws when the file cannot be read (try later; BusyError: soon); null: it names no own site. */
export async function readSite(uri: string, gapMs = IPFS_GAP_MS): Promise<CoinSite | null> {
  const meta = await readMeta(uri, gapMs);
  return meta ? siteOf(meta.website) : null;
}

/** The coin's metadata file (creator-set: website, twitter, description...). Throws as readSite does; null: none to read, or not JSON-sized. */
export async function readMeta(uri: string, gapMs = IPFS_GAP_MS, tries = IPFS_TRIES): Promise<Record<string, unknown> | null> {
  let failed: unknown = null;
  for (const { url, ipfs } of metadataUrls(uri)) {
    for (let n = 0; n < (ipfs ? tries : 1); n++) {
      if (ipfs) await ipfsTurn(gapMs);
      try {
        return await read(url, ipfs);
      } catch (err) {
        failed = err;
        if (!(err instanceof BusyError)) break;
      }
    }
  }
  if (failed) throw failed;
  return null;
}

async function read(url: string, ipfs: boolean): Promise<Record<string, unknown> | null> {
  const res = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(READ_TIMEOUT_MS) });
  if (!res.ok || !res.body) {
    await res.body?.cancel();
    if (ipfs && res.status === 429) throw new BusyError("IPFS gateway busy");
    throw new Error(`metadata HTTP ${res.status}`);
  }
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const part of res.body as unknown as AsyncIterable<Uint8Array>) {
    size += part.length;
    // Leaving the loop cancels the download.
    if (size > READ_MAX_BYTES) return null;
    parts.push(part);
  }
  const body: unknown = JSON.parse(Buffer.concat(parts).toString("utf8"));
  return body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
}

const PAGE_MAX_BYTES = 1024 * 1024;
const PAGE_MS = 6_000;
const REDIRECTS = 2;

/**
 * A coin site's page as text, its first 1 MB; nothing in it runs. The creator picks the address, so every hop must pass
 * publicUrl (https, a public name). ponytail: a public name that resolves to a private address is not caught, but https
 * needs a valid certificate for that name, and only "is this address on the page" ever leaves here.
 */
export async function readPage(start: string, get: typeof fetch = fetch): Promise<string> {
  const signal = AbortSignal.timeout(PAGE_MS);
  let url: string | null = publicUrl(start);
  for (let hop = 0; hop <= REDIRECTS; hop++) {
    if (!url) throw new Error("not a public https address");
    const res = await get(url, { redirect: "manual", signal, headers: { accept: "text/html" } });
    const next = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
    if (next) {
      await res.body?.cancel();
      url = URL.canParse(next, url) ? publicUrl(new URL(next, url).toString()) : null;
      continue;
    }
    if (!res.ok || !res.body || !/^(text\/|application\/(xhtml|json))/i.test(res.headers.get("content-type") ?? "")) {
      await res.body?.cancel();
      throw new Error(`page HTTP ${res.status}`);
    }
    const parts: Uint8Array[] = [];
    let size = 0;
    for await (const part of res.body as unknown as AsyncIterable<Uint8Array>) {
      parts.push(part);
      size += part.length;
      if (size >= PAGE_MAX_BYTES) break;
    }
    return Buffer.concat(parts).toString("utf8");
  }
  throw new Error("too many redirects");
}
