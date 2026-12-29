import assert from "node:assert/strict";
import test from "node:test";
import { Keypair } from "@solana/web3.js";
import bs58 from "bs58";
import { randomBytes } from "node:crypto";
import { addRows, deriveKey, MAX_ACCOUNTS, parseSecret, seal, unseal, type Store } from "./accounts.ts";

test("a sealed key opens with the same passphrase only, and the box holds no plaintext", () => {
  const kp = Keypair.generate();
  const salt = randomBytes(16);
  const box = seal(kp.secretKey, deriveKey("correct horse battery", salt));
  assert.deepEqual(new Uint8Array(unseal(box, deriveKey("correct horse battery", salt))), kp.secretKey);
  assert.throws(() => unseal(box, deriveKey("wrong horse battery!", salt)));
  const text = JSON.stringify(box);
  assert.ok(!text.includes(bs58.encode(kp.secretKey)) && !text.includes(Buffer.from(kp.secretKey).toString("base64")));
});

test("a tampered box is refused", () => {
  const key = deriveKey("correct horse battery", randomBytes(16));
  const box = seal(Keypair.generate().secretKey, key);
  const bytes = Buffer.from(box.data, "base64");
  bytes[0] = bytes[0]! ^ 1;
  assert.throws(() => unseal({ ...box, data: bytes.toString("base64") }, key));
});

test("secret keys import from base58 or a JSON array", () => {
  const kp = Keypair.generate();
  assert.equal(parseSecret(bs58.encode(kp.secretKey)).publicKey.toBase58(), kp.publicKey.toBase58());
  assert.equal(parseSecret(JSON.stringify([...kp.secretKey])).publicKey.toBase58(), kp.publicKey.toBase58());
  assert.throws(() => parseSecret("not a key"), /not a Solana secret key/);
});

test("addRows refuses past the cap and a taken name, and seals each new key", () => {
  const key = deriveKey("correct horse battery", randomBytes(16));
  const store: Store = { v: 1, salt: "", check: seal(Buffer.from("x"), key), wallets: [] };
  const rows = addRows(store, key, [{ name: "a-1", kp: Keypair.generate() }, { name: "a-2", kp: Keypair.generate() }]);
  assert.equal(store.wallets.length, 2);
  assert.equal(new Uint8Array(unseal(rows[0]!, key)).length, 64);
  assert.throws(() => addRows(store, key, [{ name: "A-1", kp: Keypair.generate() }]), /named A-1 already/);
  const many = Array.from({ length: MAX_ACCOUNTS - 1 }, (_, i) => ({ name: `b-${i}`, kp: Keypair.generate() }));
  assert.throws(() => addRows(store, key, many), /at most/);
  // Archiving frees room under the cap.
  store.wallets[0]!.archived = true;
  addRows(store, key, many);
  assert.equal(store.wallets.length, MAX_ACCOUNTS + 1);
});

// The store's file functions use paths under secrets/: each case runs in its own empty temp directory.
async function inTemp(fn: () => Promise<void>): Promise<void> {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const was = process.cwd();
  const pass = process.env.WALLETS_PASSPHRASE;
  const dir = await mkdtemp(`${tmpdir()}/pfbot-keys-`);
  const g = globalThis as { __pfbotAccounts?: unknown; __pfbotKeyQueue?: unknown; __pfbotKeyCheck?: unknown };
  const reset = () => {
    g.__pfbotAccounts = undefined;
    g.__pfbotKeyQueue = undefined;
    g.__pfbotKeyCheck = undefined;
  };
  process.chdir(dir);
  process.env.WALLETS_PASSPHRASE = "correct horse battery";
  reset();
  try {
    await fn();
  } finally {
    process.chdir(was);
    if (pass == null) delete process.env.WALLETS_PASSPHRASE;
    else process.env.WALLETS_PASSPHRASE = pass;
    reset();
    // Test keys under a known passphrase: never left in the OS temp dir.
    await rm(dir, { recursive: true, force: true });
  }
}

test("concurrent creates, renames and archives keep every key, logged and readable", async () => {
  await inTemp(async () => {
    const a = await import("./accounts.ts");
    const first = await a.createAccount("seed");
    const made = await Promise.all([
      ...Array.from({ length: 12 }, (_, i) => a.createAccount(`w-${i}`)),
      a.renameAccount(first.pubkey, "seed-2"),
      a.setArchived(first.pubkey, true),
      a.createAccounts("bulk", 5),
    ]);
    const list = await a.listAccounts();
    assert.equal(list.length, 1 + 12 + 5);
    assert.deepEqual(await a.checkKeys(), []);
    assert.equal((await a.keyLog()).length, 18);
    assert.ok(made.length > 0);
  });
});

test("a lost store is restored from the key log, and checkKeys flags it until then", async () => {
  await inTemp(async () => {
    const a = await import("./accounts.ts");
    const { unlink, writeFile, readFile } = await import("node:fs/promises");
    const w1 = await a.createAccount("one");
    const w2 = await a.createAccount("two");
    // Drop "two" from the store by hand (as a bad write would): flagged, then restored.
    const store = JSON.parse(await readFile(a.ACCOUNTS_FILE, "utf8"));
    store.wallets = store.wallets.filter((w: { pubkey: string }) => w.pubkey !== w2.pubkey);
    await writeFile(a.ACCOUNTS_FILE, JSON.stringify(store));
    assert.match((await a.checkKeys()).join(), /two .* is in secrets\/keys.jsonl but not in/);
    assert.deepEqual((await a.restoreMissing(false)).restored, [w2.pubkey]);
    await a.restoreMissing(true);
    assert.deepEqual(await a.checkKeys(), []);
    // The whole store gone: a new wallet is refused (it would start a fresh store over the old keys) until restored.
    await unlink(a.ACCOUNTS_FILE);
    await assert.rejects(a.createAccount("three"), /missing but backups exist/);
    const back = await a.restoreMissing(true);
    assert.deepEqual(back.restored.sort(), [w1.pubkey, w2.pubkey].sort());
    assert.deepEqual(await a.checkKeys(), []);
  });
});

test("pruneBackups keeps the newest copy holding each wallet, past the count", async () => {
  await inTemp(async () => {
    const a = await import("./accounts.ts");
    const { mkdir, writeFile, readdir } = await import("node:fs/promises");
    await mkdir(a.BACKUP_DIR, { recursive: true });
    const copy = (n: number, keys: string[]) => writeFile(`${a.BACKUP_DIR}/wallets-2026-11-27T00-00-0${n}.json`, JSON.stringify({ v: 1, salt: "s", check: {}, wallets: keys.map((pubkey) => ({ pubkey })) }));
    await copy(1, ["A"]); // oldest: the only copy holding A
    await copy(2, ["B"]);
    await copy(3, ["B"]);
    await copy(4, ["B"]);
    await a.pruneBackups(a.BACKUP_DIR, 1);
    assert.deepEqual((await readdir(a.BACKUP_DIR)).sort(), ["wallets-2026-11-27T00-00-01.json", "wallets-2026-11-27T00-00-04.json"]);
  });
});

test("two bulk creates at once take different numbers; a torn backup does not stop a restore", async () => {
  await inTemp(async () => {
    const a = await import("./accounts.ts");
    const { writeFile, unlink, mkdir } = await import("node:fs/promises");
    const [x, y] = await Promise.all([a.createAccounts("bot", 3), a.createAccounts("bot", 3)]);
    assert.equal(new Set([...x!, ...y!].map((w) => w.name)).size, 6);
    await mkdir(a.BACKUP_DIR, { recursive: true });
    await writeFile(`${a.BACKUP_DIR}/wallets-9999-torn.json`, '{"v":1,"salt":"x","wall');
    await unlink(a.ACCOUNTS_FILE);
    assert.equal((await a.restoreMissing(true)).restored.length, 6);
    assert.deepEqual(await a.checkKeys(), []);
  });
});

test("a corrupt store is restored around (moved aside, kept); a dropped key added again counts again", async () => {
  await inTemp(async () => {
    const a = await import("./accounts.ts");
    const { writeFile, appendFile, readdir } = await import("node:fs/promises");
    const w = await a.createAccount("one");
    await writeFile(a.ACCOUNTS_FILE, '{"v":1,"sal');
    assert.match((await a.checkKeys()).join(), /cannot be read/);
    const r = await a.restoreMissing(true);
    assert.deepEqual(r.restored, [w.pubkey]);
    assert.ok(r.corrupt && (await readdir("secrets")).some((n) => n.startsWith("wallets.json.corrupt-")));
    assert.deepEqual(await a.checkKeys(), []);
    // A drop line before the key's latest line does not hide it: drop it from the store and the check must see it.
    await appendFile(a.KEY_LOG, JSON.stringify({ at: 0, pubkey: w.pubkey, dropped: true }) + "\n");
    const line = (await a.keyLog()).length;
    assert.equal(line, 0); // dropped now
    await a.seedKeyLog(); // the store still holds it: logged again
    assert.equal((await a.keyLog()).length, 1);
  });
});

test("a row whose key no longer opens is replaced from a good backup, name kept", async () => {
  await inTemp(async () => {
    const a = await import("./accounts.ts");
    const { readFile, writeFile } = await import("node:fs/promises");
    const w = await a.createAccount("keep-me");
    await a.renameAccount(w.pubkey, "keep-me-2"); // a save, so a backup holds the good row
    const store = JSON.parse(await readFile(a.ACCOUNTS_FILE, "utf8"));
    const bytes = Buffer.from(store.wallets[0].data, "base64");
    bytes[0] = bytes[0]! ^ 1;
    store.wallets[0].data = bytes.toString("base64");
    await writeFile(a.ACCOUNTS_FILE, JSON.stringify(store));
    assert.match((await a.checkKeys()).join(), /does not open/);
    assert.deepEqual((await a.restoreMissing(true)).restored, [w.pubkey]);
    assert.deepEqual(await a.checkKeys(), []);
    assert.equal((await a.listAccounts())[0]!.name, "keep-me-2");
  });
});

test("a restore that finds nothing never moves a corrupt store away; prune keeps an older copy whose row still opens", async () => {
  await inTemp(async () => {
    const a = await import("./accounts.ts");
    const { writeFile, readdir, mkdir } = await import("node:fs/promises");
    await writeFile(a.ACCOUNTS_FILE, "{broken").catch(async () => {
      await mkdir("secrets", { recursive: true });
      await writeFile(a.ACCOUNTS_FILE, "{broken");
    });
    const r = await a.restoreMissing(true);
    assert.deepEqual([r.restored, r.corrupt], [[], undefined]);
    assert.ok((await readdir("secrets")).includes("wallets.json"));
    await mkdir(a.BACKUP_DIR, { recursive: true });
    const copy = (n: number, data: string) => writeFile(`${a.BACKUP_DIR}/wallets-2026-11-27T00-00-0${n}.json`, JSON.stringify({ v: 1, salt: "s", check: {}, wallets: [{ pubkey: "A", iv: "i", tag: "t", data }] }));
    await copy(1, "good");
    await copy(2, "bad");
    await copy(3, "bad");
    await a.pruneBackups(a.BACKUP_DIR, 1);
    assert.deepEqual((await readdir(a.BACKUP_DIR)).sort(), ["wallets-2026-11-27T00-00-01.json", "wallets-2026-11-27T00-00-03.json"]);
  });
});

test("a lock left by a crashed process is taken over", async () => {
  await inTemp(async () => {
    const a = await import("./accounts.ts");
    const { writeFile, utimes, mkdir } = await import("node:fs/promises");
    await mkdir("secrets", { recursive: true });
    await writeFile("secrets/wallets.lock", "crashed");
    const old = new Date(Date.now() - 120_000);
    await utimes("secrets/wallets.lock", old, old);
    await a.createAccount("after-crash");
    assert.deepEqual(await a.checkKeys(), []);
  });
});

test("an old lock whose process is still running (asleep, stalled) is never taken over", async () => {
  await inTemp(async () => {
    const a = await import("./accounts.ts");
    const { writeFile, utimes, mkdir } = await import("node:fs/promises");
    await mkdir("secrets", { recursive: true });
    await writeFile("secrets/wallets.lock", `${process.pid}:paused`);
    const old = new Date(Date.now() - 120_000);
    await utimes("secrets/wallets.lock", old, old);
    await assert.rejects(a.checkKeys([], 300), (err: { code?: string }) => err.code === a.LOCK_BUSY);
  });
});

test("a wallet held only by a cut-off store (no backup, no log line) is salvaged from it; a dropped key stays restorable", async () => {
  await inTemp(async () => {
    const a = await import("./accounts.ts");
    const { readFile, writeFile, rm } = await import("node:fs/promises");
    const w = await a.createAccount("only-here");
    await rm(a.KEY_LOG);
    await rm(a.BACKUP_DIR, { recursive: true, force: true });
    const text = await readFile(a.ACCOUNTS_FILE, "utf8");
    await writeFile(a.ACCOUNTS_FILE, text.slice(0, text.lastIndexOf("}") - 3)); // cut off: no longer parses
    const r = await a.restoreMissing(true);
    assert.deepEqual(r.restored, [w.pubkey]);
    assert.ok(r.corrupt);
    assert.deepEqual(await a.checkKeys(), []);
    // The restored store keeps the cut-off store's salt: one salt for old and restored keys.
    assert.equal(JSON.parse(await readFile(a.ACCOUNTS_FILE, "utf8")).salt, /"salt"\s*:\s*"([^"]+)"/.exec(text)?.[1]);
  });
});

test("a lost key imported again whose save fails stays flagged by the key check", async () => {
  await inTemp(async () => {
    const a = await import("./accounts.ts");
    const { readFile, writeFile, chmod, mkdir } = await import("node:fs/promises");
    const w = await a.createAccount("lost");
    await mkdir(a.BACKUP_DIR, { recursive: true });
    const secret = await a.exportAccount(w.pubkey, "correct horse battery");
    const store = JSON.parse(await readFile(a.ACCOUNTS_FILE, "utf8"));
    await writeFile(a.ACCOUNTS_FILE, JSON.stringify({ ...store, wallets: [] })); // the key lost from the store
    assert.equal((await a.checkKeys()).length, 1);
    await chmod(a.BACKUP_DIR, 0o500); // the save's backup step fails
    try {
      await assert.rejects(a.importAccount("lost-again", secret));
    } finally {
      await chmod(a.BACKUP_DIR, 0o700);
    }
    assert.match((await a.checkKeys()).join(";"), new RegExp(w.pubkey));
  });
});

test("a key from a failed save is listed as dropped, not missing, and restored only when asked", async () => {
  await inTemp(async () => {
    const a = await import("./accounts.ts");
    const { chmod, mkdir } = await import("node:fs/promises");
    await a.createAccount("first");
    await mkdir(a.BACKUP_DIR, { recursive: true });
    await chmod(a.BACKUP_DIR, 0o500); // the next save's backup step fails
    try {
      await assert.rejects(a.createAccount("failed"));
    } finally {
      await chmod(a.BACKUP_DIR, 0o700);
    }
    assert.deepEqual(await a.checkKeys(), []);
    const dry = await a.restoreMissing(false);
    assert.deepEqual(dry.restored, []);
    assert.equal(dry.dropped.length, 1);
    assert.deepEqual((await a.restoreMissing(false, true)).restored, dry.dropped);
  });
});

test("the cached key check answers anew as soon as the key files change", async () => {
  await inTemp(async () => {
    const a = await import("./accounts.ts");
    const { readFile, writeFile } = await import("node:fs/promises");
    await a.createAccount("cached");
    assert.deepEqual(await a.keyCheckCached(), []);
    const store = JSON.parse(await readFile(a.ACCOUNTS_FILE, "utf8"));
    await new Promise((ok) => setTimeout(ok, 20)); // a new modify time
    await writeFile(a.ACCOUNTS_FILE, JSON.stringify({ ...store, wallets: [] }));
    assert.equal((await a.keyCheckCached()).length, 1);
  });
});
