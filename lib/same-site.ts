import { PublicKey } from "@solana/web3.js";

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Host is this machine. Refuses DNS rebinding, where a foreign name points at 127.0.0.1. */
export function offHost(req: Request): boolean {
  const host = req.headers.get("host");
  if (!host) return true;
  try {
    return !LOOPBACK.has(new URL(`http://${host}`).hostname);
  } catch {
    return true;
  }
}

/**
 * Only this page may call a paid or trading route. JSON forces a CORS preflight, Origin must be
 * present (browsers always send it on POST; curl from the network does not) and match the host.
 */
export function foreign(req: Request): boolean {
  if (offHost(req)) return true;
  if (!req.headers.get("content-type")?.startsWith("application/json")) return true;
  const origin = req.headers.get("origin");
  if (!origin) return true;
  try {
    return new URL(origin).host !== req.headers.get("host");
  } catch {
    return true; // Origin "null" from a sandboxed frame
  }
}

/**
 * For GETs that cost money. Browsers tag every request with Sec-Fetch-Site; an <img> or link from
 * another site says "cross-site". No header means a non-browser on this machine (the app is loopback-only).
 */
export function crossSite(req: Request): boolean {
  if (offHost(req)) return true;
  const site = req.headers.get("sec-fetch-site");
  return site != null && site !== "same-origin";
}

export const FORBIDDEN = () => Response.json({ error: "forbidden" }, { status: 403 });

/** A request's mint or wallet is a real Solana address. */
export function isAddress(value: string): boolean {
  try {
    new PublicKey(value);
    return true;
  } catch {
    return false;
  }
}
