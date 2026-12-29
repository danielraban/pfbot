import assert from "node:assert/strict";
import test from "node:test";
import { crossSite, foreign, isAddress, offHost } from "./same-site.ts";

const req = (headers: Record<string, string>) => new Request("http://127.0.0.1:3000/api/trade", { method: "POST", headers });
const PAGE = { host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000", "content-type": "application/json" };

test("isAddress accepts a wallet or mint and refuses anything else", () => {
  assert.equal(isAddress("BjgKpzvkU52kUWbKNXZjSkfiSoEWx7czcxvXd6wctjk7"), true);
  assert.equal(isAddress(""), false);
  assert.equal(isAddress("abc"), false);
  assert.equal(isAddress("0OIl0OIl0OIl0OIl0OIl0OIl0OIl0OIl"), false, "not base58");
});

test("only this machine's host is served", () => {
  assert.equal(offHost(req({ host: "localhost:3000" })), false);
  assert.equal(offHost(req({ host: "evil.example" })), true, "DNS rebinding");
  assert.equal(offHost(req({})), true);
});

test("trading routes take JSON from this page only", () => {
  assert.equal(foreign(req(PAGE)), false);
  assert.equal(foreign(req({ ...PAGE, origin: "https://evil.example" })), true);
  assert.equal(foreign(req({ ...PAGE, origin: "null" })), true);
  assert.equal(foreign(req({ host: PAGE.host, "content-type": "application/json" })), true, "no Origin");
  assert.equal(foreign(req({ ...PAGE, "content-type": "text/plain" })), true, "no preflight");
});

test("paid GETs refuse cross-site requests", () => {
  assert.equal(crossSite(req({ host: PAGE.host, "sec-fetch-site": "same-origin" })), false);
  assert.equal(crossSite(req({ host: PAGE.host })), false, "a tool on this machine");
  assert.equal(crossSite(req({ host: PAGE.host, "sec-fetch-site": "cross-site" })), true);
});
