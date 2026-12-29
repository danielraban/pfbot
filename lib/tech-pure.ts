/** The Tech tab's pure parts: which coins are worth asking about, and the page text the classifier reads. lib/tech.ts runs them. */
import { siteOf } from "./coin-site.ts";

export type CoinMeta = { website?: unknown; twitter?: unknown; telegram?: unknown; description?: unknown };

/** The X handle when the link is a profile (x.com/name), else null: a post, a community, a search or no link at all. */
export function twitterProfile(link: unknown): string | null {
  if (typeof link !== "string") return null;
  const text = link.trim();
  if (!text) return null;
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return null;
  }
  const host = url.hostname.replace(/^(www|mobile)\./, "");
  if (host !== "x.com" && host !== "twitter.com") return null;
  const parts = url.pathname.split("/").filter(Boolean);
  if (parts.length !== 1) return null;
  const handle = parts[0];
  // X's own pages are not an account.
  if (!/^[A-Za-z0-9_]{1,15}$/.test(handle) || /^(home|search|explore|i|intent|share|hashtag|messages|settings|notifications)$/i.test(handle)) return null;
  return handle;
}

/**
 * A coin worth reading its site for: an own site (any ending, .fun too) and a project X profile. A news or meme coin
 * links a post, not an account. No word lists: the classifier decides what the site is.
 */
export function techCandidate(meta: CoinMeta): { host: string; site: string; handle: string } | null {
  const site = siteOf(meta.website);
  const handle = twitterProfile(meta.twitter);
  if (!site || !handle) return null;
  const raw = String(meta.website).trim();
  return { host: site.host, site: /^https?:\/\//i.test(raw) ? raw : `https://${raw}`, handle };
}

/**
 * The Tech tab row a coin's metadata makes, or null for none. ask: worth the classifier (techCandidate). real: its own
 * site has a real ending (coin-site.ts REAL_ENDINGS), listed with or without a verdict. handle: "" when no X profile.
 */
export function siteRow(meta: CoinMeta): { host: string; site: string; handle: string; real: boolean; ask: boolean } | null {
  const site = siteOf(meta.website);
  if (!site) return null;
  const ask = techCandidate(meta) != null;
  const real = site.kind === "real";
  if (!ask && !real) return null;
  const raw = String(meta.website).trim();
  return { host: site.host, site: /^https?:\/\//i.test(raw) ? raw : `https://${raw}`, handle: twitterProfile(meta.twitter) ?? "", real, ask };
}

const decode = (s: string) =>
  s
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Math.min(Number(n), 0x10ffff)));

/** What a page says: its title, meta description, the first `max` characters of visible text, and its outside links' hosts. */
export function pageText(html: string, max = 2_000): { title: string; description: string; text: string; links: string[] } {
  const title = decode(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? "").replace(/\s+/g, " ").trim();
  const metaTag = /<meta[^>]+(?:name|property)=["'](?:description|og:description)["'][^>]*>/i.exec(html)?.[0] ?? "";
  const description = decode(/content=["']([^"']*)["']/i.exec(metaTag)?.[1] ?? "").trim();
  const text = decode(
    html
      .replace(/<(script|style|noscript|svg|template)[\s\S]*?<\/\1>/gi, " ")
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
  const links = new Set<string>();
  for (const m of html.matchAll(/href=["'](https?:\/\/[^"'\s>]+)/gi)) {
    try {
      links.add(new URL(m[1]).hostname.replace(/^www\./, ""));
    } catch {
      // not an address
    }
    if (links.size >= 20) break;
  }
  return { title, description, text, links: [...links] };
}
