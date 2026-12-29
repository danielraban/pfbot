import assert from "node:assert/strict";
import { test } from "node:test";
import { pageText, siteRow, techCandidate, twitterProfile } from "./tech-pure.ts";

test("twitterProfile: accounts only, never posts or X's own pages", () => {
  assert.equal(twitterProfile("https://x.com/use_tapp"), "use_tapp");
  assert.equal(twitterProfile("twitter.com/JellyTerminal/"), "JellyTerminal");
  assert.equal(twitterProfile("https://x.com/elonmusk/status/123"), null);
  assert.equal(twitterProfile("https://x.com/i/communities/123"), null);
  assert.equal(twitterProfile("https://x.com/search?q=coin"), null);
  assert.equal(twitterProfile("https://x.com/home"), null);
  assert.equal(twitterProfile("https://t.me/coin"), null);
  assert.equal(twitterProfile(""), null);
  assert.equal(twitterProfile(42), null);
});

test("techCandidate: own site (.fun too) and a profile link", () => {
  assert.deepEqual(techCandidate({ website: "https://usetapp.fun", twitter: "https://x.com/use_tapp" }), { host: "usetapp.fun", site: "https://usetapp.fun", handle: "use_tapp" });
  assert.equal(techCandidate({ website: "jellyterminal.fun", twitter: "https://x.com/JellyTerminal" })?.site, "https://jellyterminal.fun");
  // A post link: a news or meme coin.
  assert.equal(techCandidate({ website: "https://usetapp.fun", twitter: "https://x.com/someone/status/1" }), null);
  // No own site: a free host or a social page.
  assert.equal(techCandidate({ website: "https://coin.vercel.app", twitter: "https://x.com/coin" }), null);
  assert.equal(techCandidate({ twitter: "https://x.com/coin" }), null);
});

test("siteRow: real endings listed without X, .fun only with an X profile, social pages never", () => {
  assert.deepEqual(siteRow({ website: "https://foo.ai" }), { host: "foo.ai", site: "https://foo.ai", handle: "", real: true, ask: false });
  assert.deepEqual(siteRow({ website: "foo.com", twitter: "https://x.com/foo" }), { host: "foo.com", site: "https://foo.com", handle: "foo", real: true, ask: true });
  assert.deepEqual(siteRow({ website: "https://usetapp.fun", twitter: "https://x.com/use_tapp" }), { host: "usetapp.fun", site: "https://usetapp.fun", handle: "use_tapp", real: false, ask: true });
  assert.equal(siteRow({ website: "https://usetapp.fun" }), null);
  assert.equal(siteRow({ website: "https://x.com/foo/status/1", twitter: "https://x.com/foo" }), null);
  assert.equal(siteRow({ website: "https://coin.vercel.app" }), null);
});

test("pageText: title, description, visible text, outside links; scripts dropped", () => {
  const html = `<html><head><title> Tapp &amp; go </title><meta name="description" content="Tap to trade &quot;fast&quot;"><style>.a{}</style></head>
    <body><script>alert(1)</script><h1>Trade in one tap</h1><!-- hidden --><a href="https://github.com/tapp/app">code</a><a href="/docs">docs</a></body></html>`;
  const page = pageText(html);
  assert.equal(page.title, "Tapp & go");
  assert.equal(page.description, 'Tap to trade "fast"');
  assert.ok(page.text.includes("Trade in one tap"));
  assert.ok(!page.text.includes("alert") && !page.text.includes("hidden"));
  assert.deepEqual(page.links, ["github.com"]);
  assert.equal(pageText("x".repeat(5_000), 100).text.length, 100);
});
