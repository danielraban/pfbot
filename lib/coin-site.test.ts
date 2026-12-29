import assert from "node:assert/strict";
import { test } from "node:test";
import { BusyError, metadataUrls, onSharedIpfs, readSite, siteOf, readPage } from "./coin-site.ts";

test("siteOf: the ending decides real or cheap; www and a missing https:// do not matter", () => {
  assert.deepEqual(siteOf("https://opeq.io/"), { host: "opeq.io", kind: "real" });
  assert.deepEqual(siteOf("www.Pcatsol.com/buy?x=1"), { host: "pcatsol.com", kind: "real" });
  assert.deepEqual(siteOf("https://app.percolator.ai"), { host: "app.percolator.ai", kind: "real" });
  for (const u of ["https://benicoin.lol", "ntwrk.party", "https://a.fun", "https://a.xyz"]) assert.equal(siteOf(u)?.kind, "cheap", u);
});

test("siteOf: social pages, free hosts and borrowed sites are not the coin's own", () => {
  for (const u of ["https://x.com/i/communities/1", "https://mobile.twitter.com/a", "t.me/coin", "https://pump.fun/coin/a", "https://coin.vercel.app", "https://me.github.io/x", "https://finance.yahoo.com/a", "https://en.wikipedia.org/wiki/Cat", "https://x.ai/bot", "https://shop.myshopify.com", "https://a.streamlit.app", "https://me.itch.io"]) assert.equal(siteOf(u), null, u);
  for (const u of ["https://committees.parliament.uk/committee/203/news", "https://www.buildabear.com/a-bear/25567.html"]) assert.equal(siteOf(u), null, u);
  assert.equal(siteOf("https://opeq.io/app")?.kind, "real", "one folder is still its own");
  // A look-alike ending in the same letters is its own domain.
  assert.equal(siteOf("https://notx.com")?.kind, "real");
});

test("siteOf: junk is no site", () => {
  for (const u of [undefined, null, 5, "", "  ", "none", "coming soon.com", "javascript:alert(1)", "ftp://a.com", "hello@gmail.com", "https://1.2.3.4", "http://localhost"]) assert.equal(siteOf(u), null, String(u));
});

const urls = (u: string) => metadataUrls(u).map((x) => x.url);

test("metadataUrls: public https names only", () => {
  assert.deepEqual(urls("https://metadata.example.com/a.json"), ["https://metadata.example.com/a.json"]);
  for (const u of ["http://example.com/a", "https://localhost/a", "https://localhost./a", "https://127.0.0.1/a", "https://127.1/a", "https://0x7f000001/a", "https://2130706433/a", "https://192.168.1.1/a", "https://[::1]/a", "https://nas.local/a", "https://a.internal/", "https://example.com:8443/a", "https://u:p@example.com/a", "junk"]) assert.deepEqual(urls(u), [], u);
});

test("metadataUrls: public gateways go to the shared one, a launch tool's own gateway is asked first", () => {
  for (const u of ["https://ipfs.io/ipfs/bafy", "ipfs://bafy", "https://pump.mypinata.cloud/ipfs/bafy", "https://gateway.pinata.cloud/ipfs/bafy"]) assert.deepEqual(urls(u), ["https://ipfs.filebase.io/ipfs/bafy"], u);
  assert.deepEqual(urls("https://ipfs2.extraction.live/ipfs/abc"), ["https://ipfs2.extraction.live/ipfs/abc", "https://ipfs.filebase.io/ipfs/abc"]);
  // A local address is never asked, though its id may be read from the shared gateway.
  assert.deepEqual(urls("https://127.0.0.1/ipfs/abc"), ["https://ipfs.filebase.io/ipfs/abc"]);
  assert.equal(onSharedIpfs("https://ipfs.io/ipfs/bafy"), true);
  assert.equal(onSharedIpfs("https://ipfs2.extraction.live/ipfs/abc"), false);
});

test("readSite: reads website only, refuses redirects, caps the size, throws on a failed read", async (t) => {
  let reply = () => Response.json({ website: "https://opeq.io", image: "x" });
  let init: RequestInit | undefined;
  const f = t.mock.method(globalThis, "fetch", async (_: string, i: RequestInit) => ((init = i), reply()));
  assert.equal((await readSite("https://m.example.com/a"))?.host, "opeq.io");
  assert.equal(init?.redirect, "error");
  reply = () => new Response(JSON.stringify({ pad: "x".repeat(70_000), website: "https://opeq.io" }));
  assert.equal(await readSite("https://m.example.com/a"), null);
  reply = () => new Response("null");
  assert.equal(await readSite("https://m.example.com/a"), null);
  reply = () => new Response("gone", { status: 404 });
  await assert.rejects(readSite("https://m.example.com/a"), /404/);
  const calls = f.mock.callCount();
  assert.equal(await readSite("https://127.0.0.1/a"), null);
  assert.equal(f.mock.callCount(), calls, "a local address is never fetched");
});

test("readSite: a busy shared gateway is asked again in turn, then given up as busy", async (t) => {
  const at: number[] = [];
  let refusals = 2;
  t.mock.method(globalThis, "fetch", async () => (at.push(Date.now()), refusals-- > 0 ? new Response("", { status: 429 }) : Response.json({ website: "https://opeq.io" })));
  assert.equal((await readSite("ipfs://bafy", 60))?.host, "opeq.io");
  assert.equal(at.length, 3);
  // Two gaps are 120 ms; a busy machine can start the first read late, so half of that is enough.
  assert.ok(at[2]! - at[0]! >= 60, "spaced by the gap");
  refusals = 99;
  await assert.rejects(readSite("ipfs://bafy", 1), BusyError);
});

test("readPage: follows safe redirects only, and reads text pages only", async () => {
  const asked: string[] = [];
  const web = (pages: Record<string, () => Response>) => (async (url: string | URL | Request) => {
    asked.push(String(url));
    return (pages[String(url)] ?? (() => new Response("", { status: 404 })))();
  }) as typeof fetch;
  const html = (text: string, type = "text/html") => () => new Response(text, { headers: { "content-type": type } });
  const to = (location: string) => () => new Response(null, { status: 308, headers: { location } });
  assert.equal(await readPage("https://a.com", web({ "https://a.com/": to("https://www.a.com/"), "https://www.a.com/": html("CA: x") })), "CA: x");
  for (const bad of ["https://127.0.0.1/", "http://a.com/", "https://router.local/", "https://[::1]/"]) {
    asked.length = 0;
    await assert.rejects(readPage("https://a.com", web({ "https://a.com/": to(bad) })), /not a public/);
    assert.deepEqual(asked, ["https://a.com/"]);
    await assert.rejects(readPage(bad, web({})), /not a public/);
  }
  await assert.rejects(readPage("https://a.com", web({ "https://a.com/": to("https://a.com/") })), /too many redirects/);
  await assert.rejects(readPage("https://a.com", web({ "https://a.com/": html("x", "image/png") })));
  // An endless page: cut at 1 MB.
  const endless = () => new Response(new ReadableStream({ pull: (c) => c.enqueue(new Uint8Array(65_536).fill(121)) }), { headers: { "content-type": "text/html" } });
  assert.equal((await readPage("https://a.com", web({ "https://a.com/": endless }))).length, 1024 * 1024);
});
