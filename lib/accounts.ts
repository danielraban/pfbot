// The Accounts tab's extra wallets: keys made here (Keypair.generate) or imported, kept in secrets/wallets.json encrypted
// with AES-256-GCM under a key derived (scrypt) from WALLETS_PASSPHRASE in .env. The page only ever sees public keys.
import { Keypair } from "@solana/web3.js";
import bs58 from "bs58";
import { createCipheriv, createDecipheriv, randomBytes, randomUUID, scryptSync, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { chmod, copyFile, mkdir, open, readdir, readFile, rename, stat, unlink, utimes, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export const ACCOUNTS_FILE = "secrets/wallets.json";
/** A copy of wallets.json from before each save (mode 600). Pruned to KEEP_BACKUPS, never losing a key's newest copy. */
export const BACKUP_DIR = "secrets/backups";
/** Append-only: one sealed line per key ever added (with its salt), written and synced before the store is saved. */
export const KEY_LOG = "secrets/keys.jsonl";
const KEEP_BACKUPS = 200;
export type KeyLine = { at: number; name: string; pubkey: string; salt: string } & Sealed;
/** A key line whose store save then failed: the key never became a wallet. Not checked, but still restorable. */
type DroppedLine = { at: number; pubkey: string; dropped: true };
export const MAX_ACCOUNTS = 50;

type Sealed = { iv: string; tag: string; data: string };
export type AccountRow = { name: string; pubkey: string; at: number; archived?: boolean } & Sealed;
export type Store = { v: 1; salt: string; check: Sealed; wallets: AccountRow[] };

// scrypt's cost: about 0.1 s once per process (the derived key is kept in memory), far too slow to guess at scale.
const SCRYPT = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const CHECK = "pfbot-accounts";

export function deriveKey(passphrase: string, salt: Buffer): Buffer {
  return scryptSync(passphrase, salt, 32, SCRYPT);
}

export function seal(plain: Uint8Array, key: Buffer): Sealed {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([cipher.update(plain), cipher.final()]);
  return { iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: data.toString("base64") };
}

/** Throws on a wrong key or a tampered file (GCM's tag). */
export function unseal(box: Sealed, key: Buffer): Buffer {
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(box.iv, "base64"));
  decipher.setAuthTag(Buffer.from(box.tag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(box.data, "base64")), decipher.final()]);
}

/** A secret key from base58 (Phantom's export) or a JSON byte array (solana-keygen's file). */
export function parseSecret(text: string): Keypair {
  const t = text.trim();
  try {
    const bytes = t.startsWith("[") ? Uint8Array.from(JSON.parse(t) as number[]) : bs58.decode(t);
    return Keypair.fromSecretKey(bytes);
  } catch {
    throw new Error("not a Solana secret key (base58 or a JSON array of 64 numbers)");
  }
}

function passphrase(): string {
  const p = process.env.WALLETS_PASSPHRASE ?? "";
  if (p.length < 12) throw new Error("set WALLETS_PASSPHRASE in .env (12+ characters) and restart: it encrypts the wallets' keys");
  return p;
}

type Mem = { key?: Buffer; salt?: string; signers: Map<string, Keypair> };
function mem(): Mem {
  const g = globalThis as typeof globalThis & { __pfbotAccounts?: Mem };
  return (g.__pfbotAccounts ??= { signers: new Map() });
}

const parseStore = (text: string | null): Store | null => (text ? (JSON.parse(text) as Store) : null);
const noFile = (err: NodeJS.ErrnoException) => {
  if (err.code === "ENOENT") return null;
  throw err;
};

async function load(file = ACCOUNTS_FILE): Promise<Store | null> {
  return parseStore(await readFile(file, "utf8").catch(noFile));
}

/** load() for a sync caller (accountSignerSync). */
function loadSync(): Store | null {
  let text: string | null;
  try {
    text = readFileSync(ACCOUNTS_FILE, "utf8");
  } catch (err) {
    text = noFile(err as NodeJS.ErrnoException);
  }
  return parseStore(text);
}

/** The store's key, checked against its sealed marker: a changed passphrase is refused, not used to write new keys. */
function keyFor(store: Store): Buffer {
  const m = mem();
  if (m.key && m.salt === store.salt) return m.key;
  const key = deriveKey(passphrase(), Buffer.from(store.salt, "base64"));
  try {
    if (unseal(store.check, key).toString() !== CHECK) throw new Error();
  } catch {
    throw new Error("WALLETS_PASSPHRASE does not open secrets/wallets.json (changed since the wallets were made?)");
  }
  m.key = key;
  m.salt = store.salt;
  return key;
}

function fresh(): Store {
  const salt = randomBytes(16);
  const key = deriveKey(passphrase(), salt);
  const m = mem();
  m.key = key;
  m.salt = salt.toString("base64");
  return { v: 1, salt: m.salt, check: seal(Buffer.from(CHECK), key), wallets: [] };
}

/**
 * Every change to the key store runs here, one at a time (load, change, save): two at once would each save their own
 * copy and the second would drop the first's new wallet. On globalThis, as boot and routes load separate module copies.
 */
function mutate<T>(fn: () => Promise<T>, lockWaitMs?: number): Promise<T> {
  // A bounded wait (rotation's key check, read only) goes straight to the file lock, which alone keeps it exclusive:
  // queued here it could first wait out another caller's whole 45 s lock wait.
  if (lockWaitMs != null) return withFileLock(fn, lockWaitMs);
  const g = globalThis as typeof globalThis & { __pfbotKeyQueue?: Promise<unknown> };
  // A change makes a cached key check stale through the files' stamp (keyCheckCached), from any process.
  const next = (g.__pfbotKeyQueue ?? Promise.resolve()).catch(() => undefined).then(() => withFileLock(fn, lockWaitMs));
  g.__pfbotKeyQueue = next;
  return next;
}

/** Cross-process lock (the restore script runs beside the desk): created exclusively, taken over only once stale. */
const LOCK_FILE = "secrets/wallets.lock";
const LOCK_STALE_MS = 30_000;
async function withFileLock<T>(fn: () => Promise<T>, waitMs = LOCK_WAIT_MS): Promise<T> {
  await mkdir("secrets", { recursive: true, mode: 0o700 });
  const token = `${process.pid}:${randomUUID()}`;
  for (const end = Date.now() + waitMs; ; ) {
    try {
      await writeFile(LOCK_FILE, token, { flag: "wx", mode: 0o600 });
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      // A live holder touches the lock every LOCK_BEAT_MS, so one this old was left by a crashed process, or by one that
      // is paused (stealStale takes over only a dead one's). A crash's lock is taken over before the deadline.
      if ((await ageOf(LOCK_FILE)) > LOCK_STALE_MS) await stealStale();
      if (Date.now() > end)
        throw Object.assign(new Error(`${LOCK_FILE} is held by another process: try again (delete it only if no pfbot process or restore script is running)`), { code: LOCK_BUSY });
      await new Promise((ok) => setTimeout(ok, 100));
    }
  }
  // Heartbeat: keeps the lock fresh however long the holder runs (a restore over many backups).
  // Only while the lock is still ours: a holder whose lock was taken over must not keep someone else's looking alive.
  const beat = setInterval(
    () =>
      void readFile(LOCK_FILE, "utf8")
        .then((t) => (t === token ? utimes(LOCK_FILE, new Date(), new Date()) : undefined))
        .catch(() => undefined),
    LOCK_BEAT_MS,
  );
  try {
    return await fn();
  } finally {
    clearInterval(beat);
    // Released only if it is still ours.
    if ((await readFile(LOCK_FILE, "utf8").catch(() => "")) === token) await unlink(LOCK_FILE).catch(() => undefined);
  }
}
const LOCK_BEAT_MS = 5_000;
/** The error code when the key-store lock stays held past LOCK_WAIT_MS: a wait, not a fault. */
export const LOCK_BUSY = "KEY_LOCK_BUSY";
const STEAL_FILE = `${LOCK_FILE}.steal`;

/**
 * Remove a stale lock, one waiter at a time: only the holder of STEAL_FILE (created exclusively) may, and only after
 * checking again that the lock is still stale. Another waiter can never remove a lock someone just created.
 */
async function stealStale(): Promise<void> {
  // The lock's content as seen stale: removed only if it is still exactly that one, so however two stealers interleave,
  // a lock someone just created (a new token) is never removed.
  const seen = await readFile(LOCK_FILE, "utf8").catch(() => null);
  if (seen == null) return;
  // A holder that is still running (the Mac slept, its event loop stalled) has an old lock too: never taken from it, as
  // it may still be writing. Only a dead process's lock is taken over. ponytail: a reused pid looks alive, so that lock
  // waits until removed by hand (the LOCK_BUSY message says how).
  if (holderAlive(seen)) return;
  try {
    await writeFile(STEAL_FILE, String(process.pid), { flag: "wx", mode: 0o600 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    // Someone else is stealing; a steal file left by a crash mid-steal (a step of milliseconds) is cleared once stale.
    if ((await ageOf(STEAL_FILE)) > LOCK_STALE_MS) await unlink(STEAL_FILE).catch(() => undefined);
    return;
  }
  try {
    const now = await readFile(LOCK_FILE, "utf8").catch(() => null);
    if (now === seen && (await ageOf(LOCK_FILE)) > LOCK_STALE_MS) await unlink(LOCK_FILE).catch(() => undefined);
  } finally {
    await unlink(STEAL_FILE).catch(() => undefined);
  }
}
const LOCK_WAIT_MS = 45_000;

/** The lock token's process (`pid:uuid`) is still running on this machine. */
function holderAlive(token: string): boolean {
  const pid = Number(token.split(":")[0]);
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** How long ago `path` was last modified, ms (0 when it is gone). */
async function ageOf(path: string): Promise<number> {
  return Date.now() - ((await stat(path).catch(() => null))?.mtimeMs ?? Date.now());
}

/** Now as a filename-safe stamp. */
const stampName = (): string => new Date().toISOString().replace(/[:.]/g, "-");

/** fsync a file or directory (a directory: so a rename in it survives a power cut). */
async function syncPath(path: string): Promise<void> {
  const h = await open(path, "r");
  try {
    await h.sync();
  } finally {
    await h.close();
  }
}

/** Owner-only file, written to a .tmp, synced to disk, renamed over the old one, and the directory synced. */
async function writeDurable(file: string, text: string): Promise<void> {
  const tmp = `${file}.tmp`;
  const h = await open(tmp, "w", 0o600);
  try {
    await h.writeFile(text);
    await h.sync();
  } finally {
    await h.close();
  }
  await chmod(tmp, 0o600);
  await rename(tmp, file);
  // The new file is in place now: a failed directory sync must not report the save as failed (a caller would then
  // treat a saved wallet as never made). Logged instead.
  await syncPath(dirname(file)).catch((err) => console.error(`directory sync after writing ${file} failed:`, err instanceof Error ? err.message : err));
}

/**
 * Save the store. Refused when it would drop a wallet the file on disk holds, or change the salt: a save never loses
 * a key. The file as it was is copied to BACKUP_DIR first.
 */
async function save(store: Store, file = ACCOUNTS_FILE): Promise<void> {
  await mkdir("secrets", { recursive: true, mode: 0o700 });
  const onDisk = await load(file);
  if (onDisk) {
    if (onDisk.salt !== store.salt) throw new Error(`refused to save ${file}: its salt changed (the keys would not open)`);
    const have = new Set(store.wallets.map((w) => w.pubkey));
    const lost = onDisk.wallets.filter((w) => !have.has(w.pubkey));
    if (lost.length) throw new Error(`refused to save ${file}: it would drop ${lost.length} wallet(s): ${lost.map((w) => w.pubkey).join(", ")}`);
    await backup(file);
  }
  await writeDurable(file, JSON.stringify(store, null, 1));
}

const isBackup = (name: string) => name.startsWith("wallets-") && name.endsWith(".json");

/** Copy `file` into BACKUP_DIR (synced), then prune. */
async function backup(file: string): Promise<void> {
  await mkdir(BACKUP_DIR, { recursive: true, mode: 0o700 });
  // Time first (sorts oldest to newest), then a random tail: two saves in one millisecond never share a name.
  const to = `${BACKUP_DIR}/wallets-${stampName()}-${randomUUID().slice(0, 8)}.json`;
  // Copied to a .tmp, synced, then renamed: a crash never leaves a torn file under a backup's name.
  await copyFile(file, `${to}.tmp`);
  await chmod(`${to}.tmp`, 0o600);
  await syncPath(`${to}.tmp`);
  await rename(`${to}.tmp`, to);
  await syncPath(BACKUP_DIR);
  // Reading every copy each save is slow: prune only once the count is well past the limit.
  const count = (await readdir(BACKUP_DIR).catch(() => [] as string[])).filter(isBackup).length;
  if (count > KEEP_BACKUPS + PRUNE_SLACK) await pruneBackups();
}
const PRUNE_SLACK = 50;

/**
 * Keep the newest KEEP_BACKUPS copies, and past them only copies that hold some wallet no newer copy has: every key
 * that was ever in the store keeps at least its newest copy. An unreadable copy is never deleted.
 */
export async function pruneBackups(dir = BACKUP_DIR, keep = KEEP_BACKUPS): Promise<void> {
  const names = (await readdir(dir).catch(() => [] as string[])).filter(isBackup).sort().reverse();
  const seen = new Set<string>();
  for (const [i, name] of names.entries()) {
    let store: Store | null;
    try {
      store = parseStore(await readFile(`${dir}/${name}`, "utf8"));
    } catch {
      continue;
    }
    // By sealed content, not address: a newer copy holding a corrupted row for a key does not stand in for an older
    // copy whose row for it still opens.
    const keys = store?.wallets.map((w) => `${w.pubkey}:${w.iv}:${w.tag}:${w.data}`) ?? [];
    const adds = keys.some((k) => !seen.has(k));
    keys.forEach((k) => seen.add(k));
    if (i >= keep && !adds) await unlink(`${dir}/${name}`).catch(() => undefined);
  }
}

/** Append the new rows to KEY_LOG and sync it: before the store is saved, so a key is on disk somewhere first. */
async function logKeys(salt: string, rows: AccountRow[]): Promise<void> {
  await appendSynced(KEY_LOG, rows.map(({ name, pubkey, at, iv, tag, data }) => ({ at, name, pubkey, salt, iv, tag, data }) satisfies KeyLine));
}

/** Append JSON lines to `file` (owner-only) and sync them to disk before returning. */
async function appendSynced(file: string, rows: object[]): Promise<void> {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const h = await open(file, "a", 0o600);
  try {
    await h.writeFile(rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
    await h.sync();
  } finally {
    await h.close();
  }
}

/**
 * KEY_LOG's live key lines, newest per pubkey: a "dropped" line cancels only the lines before it, so a key added again
 * later counts again. A torn line is skipped.
 */
/** Every key line ever written, dropped or not, newest first (for restores). */
async function keyLines(file = KEY_LOG): Promise<KeyLine[]> {
  const text = await readFile(file, "utf8").catch(noFile);
  return (text ?? "").split("\n").flatMap((l) => {
    try {
      const row = l ? (JSON.parse(l) as KeyLine | DroppedLine) : null;
      return row && !("dropped" in row) && row.data ? [row] : [];
    } catch {
      return [];
    }
  }).reverse();
}

export async function keyLog(file = KEY_LOG): Promise<KeyLine[]> {
  const text = await readFile(file, "utf8").catch(noFile);
  const live = new Map<string, KeyLine>();
  for (const l of (text ?? "").split("\n")) {
    let row: KeyLine | DroppedLine | null = null;
    try {
      row = l ? (JSON.parse(l) as KeyLine | DroppedLine) : null;
    } catch {
      continue;
    }
    if (!row) continue;
    if ("dropped" in row) live.delete(row.pubkey);
    else if (row.data) live.set(row.pubkey, row);
  }
  return [...live.values()];
}

/** Mark logged keys whose store save failed, so the key check does not flag a wallet that never existed. */
async function dropKeys(pubkeys: string[]): Promise<void> {
  await appendSynced(KEY_LOG, pubkeys.map((pubkey) => ({ at: Date.now(), pubkey, dropped: true }) satisfies DroppedLine));
}

/**
 * Re-read the store from disk and open each new key: the same address back, and in KEY_LOG. Throws otherwise, so a
 * rotation never funds a wallet whose key is not safely on disk.
 */
async function verifySaved(kps: Keypair[]): Promise<void> {
  const store = parseStore(await readFile(ACCOUNTS_FILE, "utf8"));
  const logged = new Set((await keyLog()).map((l) => l.pubkey));
  for (const kp of kps) {
    const pubkey = kp.publicKey.toBase58();
    const row = store?.wallets.find((w) => w.pubkey === pubkey);
    if (!store || !row) throw new Error(`key check failed: ${pubkey} is not in ${ACCOUNTS_FILE} after saving`);
    const back = Keypair.fromSecretKey(unseal(row, keyFor(store)));
    if (!back.publicKey.equals(kp.publicKey)) throw new Error(`key check failed: ${pubkey} does not open to the same address`);
    if (!logged.has(pubkey)) throw new Error(`key check failed: ${pubkey} is not in ${KEY_LOG}`);
  }
}

/** The row's sealed key opens with `key` to the row's own address. */
function opens(row: Sealed & { pubkey: string }, key: Buffer): boolean {
  try {
    return Keypair.fromSecretKey(unseal(row, key)).publicKey.toBase58() === row.pubkey;
  } catch {
    return false;
  }
}

/**
 * Wallet rows still readable inside a store file that will not parse as a whole (cut short, a stray byte): each
 * {...} object holding a pubkey and sealed fields, and the store's salt. Each is still checked by opening it.
 */
export function salvageRows(text: string): { salt: string | null; rows: AccountRow[] } {
  const salt = /"salt"\s*:\s*"([A-Za-z0-9+/=]+)"/.exec(text)?.[1] ?? null;
  const rows: AccountRow[] = [];
  for (const m of text.matchAll(/\{[^{}]*"pubkey"[^{}]*\}/g)) {
    try {
      const r = JSON.parse(m[0]) as AccountRow;
      if (r.pubkey && r.iv && r.tag && r.data) rows.push({ ...r, name: r.name || r.pubkey.slice(0, 8), at: r.at || 0 });
    } catch {
      // a cut-off object
    }
  }
  return { salt, rows };
}

/** Never start a fresh one over it (new salt, old keys stranded). */
async function lostStore(logged?: KeyLine[]): Promise<boolean> {
  const backups = (await readdir(BACKUP_DIR).catch(() => [] as string[])).some(isBackup);
  return backups || (logged ?? (await keyLog())).length > 0;
}

export type AccountInfo = { name: string; pubkey: string; at: number; archived: boolean };

const info = ({ name, pubkey, at, archived }: AccountRow): AccountInfo => ({ name, pubkey, at, archived: Boolean(archived) });

/** Names and public keys only. Empty with no file yet. */
export async function listAccounts(): Promise<AccountInfo[]> {
  const store = await load();
  return (store?.wallets ?? []).map(info);
}

/** Archived wallets don't count toward MAX_ACCOUNTS: archiving is how room is made. */
const activeCount = (store: Store) => store.wallets.filter((w) => !w.archived).length;

/** Adds rows to the store in memory; the caller saves once. */
export function addRows(store: Store, key: Buffer, items: { name: string; kp: Keypair }[]): AccountRow[] {
  const active = activeCount(store);
  if (active + items.length > MAX_ACCOUNTS) throw new Error(`at most ${MAX_ACCOUNTS} wallets not archived (${active} already)`);
  return items.map(({ name, kp }) => {
    const label = name.trim().slice(0, 24);
    if (!label) throw new Error("give the wallet a name");
    const pubkey = kp.publicKey.toBase58();
    if (store.wallets.some((w) => w.pubkey === pubkey)) throw new Error("that wallet is already here");
    if (store.wallets.some((w) => w.name.toLowerCase() === label.toLowerCase())) throw new Error(`a wallet is named ${label} already`);
    const row: AccountRow = { name: label, pubkey, at: Date.now(), ...seal(kp.secretKey, key) };
    store.wallets.push(row);
    return row;
  });
}

/** build: the new wallets, chosen inside the lock from the store as it is now (names, counts). */
async function add(build: (store: Store) => { name: string; kp: Keypair }[], lockWaitMs?: number): Promise<AccountInfo[]> {
  const { rows, items } = await mutate(async () => {
    let store = await load();
    if (!store && (await lostStore())) throw new Error(`${ACCOUNTS_FILE} is missing but backups exist: run node --experimental-strip-types --env-file=.env scripts/restore-keys.mjs --write`);
    store ??= fresh();
    const items = build(store);
    const rows = addRows(store, keyFor(store), items);
    const before = new Set((await keyLog()).map((l) => l.pubkey));
    await logKeys(store.salt, rows);
    try {
      await save(store);
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      await dropKeys(rows.map((r) => r.pubkey).filter((p) => !before.has(p))).catch((e2) => {
        throw new Error(`${why}; and marking its key-log line failed too (${e2 instanceof Error ? e2.message : String(e2)}): the key check will flag ${rows.map((r) => r.pubkey).join(", ")} until restore-keys.mjs is run`);
      });
      throw err;
    }
    // Saved: its signers are known whatever the read-back says. A failed read-back still throws (nothing may fund it),
    // naming the saved wallets so a caller (rotation) knows one now exists.
    for (const { kp } of items) mem().signers.set(kp.publicKey.toBase58(), kp);
    try {
      await verifySaved(items.map((i) => i.kp));
    } catch (err) {
      throw Object.assign(new Error(`${rows.length} wallet(s) saved (${rows.map((r) => r.name).join(", ")}), but the read-back check failed: ${err instanceof Error ? err.message : String(err)}. Do not make them again or fund them until the key check passes`), { saved: rows.map((r) => r.pubkey) });
    }
    return { rows, items };
  }, lockWaitMs);
  return rows.map(info);
}

export async function createAccount(name: string, lockWaitMs?: number): Promise<AccountInfo> {
  return (await add(() => [{ name, kp: Keypair.generate() }], lockWaitMs))[0]!;
}

/** n new wallets named prefix-1, prefix-2, … (numbers past the ones already taken), saved in one write. */
export async function createAccounts(prefix: string, n: number): Promise<AccountInfo[]> {
  const base = prefix.trim().slice(0, 20);
  if (!base) throw new Error("give the wallets a name");
  if (!Number.isInteger(n) || n < 1) throw new Error("make at least 1 wallet");
  return add((store) => {
    // Inside the lock: two bulk creates at once pick different numbers. Checked before the loop: a huge n would
    // otherwise build millions of names before addRows refuses it.
    const active = activeCount(store);
    if (active + n > MAX_ACCOUNTS) throw new Error(`at most ${MAX_ACCOUNTS} wallets not archived (${active} already)`);
    const taken = new Set(store.wallets.map((a) => a.name.toLowerCase()));
    const names: string[] = [];
    for (let i = 1; names.length < n; i++) if (!taken.has(`${base}-${i}`.toLowerCase())) names.push(`${base}-${i}`);
    return names.map((name) => ({ name, kp: Keypair.generate() }));
  });
}

export async function importAccount(name: string, secret: string): Promise<AccountInfo> {
  const kp = parseSecret(secret);
  return (await add(() => [{ name, kp }]))[0]!;
}

/** Hides a wallet from the tab (its key stays in the file). */
export async function setArchived(pubkey: string, on: boolean): Promise<void> {
  await mutate(async () => {
    const store = await load();
    const row = store?.wallets.find((w) => w.pubkey === pubkey);
    if (!store || !row) throw new Error("no such wallet");
    if (on) row.archived = true;
    else delete row.archived;
    await save(store);
  });
}

export async function renameAccount(pubkey: string, name: string): Promise<void> {
  const label = name.trim().slice(0, 24);
  if (!label) throw new Error("give the wallet a name");
  await mutate(async () => {
    const store = await load();
    const row = store?.wallets.find((w) => w.pubkey === pubkey);
    if (!store || !row) throw new Error("no such wallet");
    if (store.wallets.some((w) => w !== row && w.name.toLowerCase() === label.toLowerCase())) throw new Error("a wallet has that name already");
    row.name = label;
    await save(store);
  });
}

/** The wallet's keypair, decrypted once and kept in memory. Throws for a wallet not in the file. */
export async function accountSigner(pubkey: string): Promise<Keypair> {
  return mem().signers.get(pubkey) ?? signerFrom(await load(), pubkey);
}

let savedKeys: { at: number; keys: Set<string> } | undefined;
/** A saved Accounts wallet (archived too). No key opened; the file is read at most every 10 s (a new wallet shows up within that). */
export function hasAccount(pubkey: string): boolean {
  if (mem().signers.has(pubkey)) return true;
  if (!savedKeys || Date.now() - savedKeys.at > 10_000) savedKeys = { at: Date.now(), keys: new Set(loadSync()?.wallets.map((w) => w.pubkey)) };
  return savedKeys.keys.has(pubkey);
}

/** accountSigner without awaiting: the bot wallet is read on the first keypair() call (a sync path). */
export function accountSignerSync(pubkey: string): Keypair {
  return mem().signers.get(pubkey) ?? signerFrom(loadSync(), pubkey);
}

function signerFrom(store: Store | null, pubkey: string): Keypair {
  const row = store?.wallets.find((w) => w.pubkey === pubkey);
  if (!store || !row) throw new Error("no such wallet");
  const kp = Keypair.fromSecretKey(unseal(row, keyFor(store)));
  mem().signers.set(pubkey, kp);
  return kp;
}

/** The base58 secret key, only for the passphrase typed again (Export on the tab, to import into Phantom). */
export async function exportAccount(pubkey: string, typed: string): Promise<string> {
  checkTyped(typed);
  return bs58.encode((await accountSigner(pubkey)).secretKey);
}

/** Every wallet's base58 secret key, archived ones left out (to import a batch into Axiom or padre). */
export async function exportAll(typed: string): Promise<{ name: string; pubkey: string; key: string }[]> {
  checkTyped(typed);
  const list = (await listAccounts()).filter((a) => !a.archived);
  return Promise.all(list.map(async (a) => ({ name: a.name, pubkey: a.pubkey, key: bs58.encode((await accountSigner(a.pubkey)).secretKey) })));
}

function checkTyped(typed: string): void {
  const want = Buffer.from(passphrase());
  const got = Buffer.from(typed);
  if (want.length !== got.length || !timingSafeEqual(want, got)) throw new Error("wrong passphrase");
}

/**
 * Problems with the key store, empty when every key is safe: each row opens to its own address, every key ever logged
 * is in the store, and `mustHave` (the bot wallet) is too. Runs at boot, on the Accounts tab and before a rotation.
 */
export async function checkKeys(mustHave: string[] = [], lockWaitMs?: number): Promise<string[]> {
  // Under the store's lock, so it never reads a save half done (its key-log line written, the store not yet). Throws
  // with code LOCK_BUSY if another process holds the lock past LOCK_WAIT_MS: a wait, not a key problem.
  const { stamp, problems } = await mutate(async () => ({ stamp: await keyFilesStamp(), problems: await checkKeysNow(mustHave) }), lockWaitMs);
  (globalThis as typeof globalThis & { __pfbotKeyCheck?: KeyCheck }).__pfbotKeyCheck = { at: Date.now(), of: mustHave.join(","), stamp, problems };
  return problems;
}

/** The key files' modify times: a change by any process (the restore script too) makes a cached check stale. */
async function keyFilesStamp(): Promise<string> {
  const t = await Promise.all([ACCOUNTS_FILE, KEY_LOG].map((f) => stat(f).then((x) => x.mtimeMs, () => 0)));
  return t.join(",");
}

/** The last checkKeys result (boot, a rotation, or the last change), re-run when older than maxAgeMs: for page polls. */
export async function keyCheckCached(mustHave: string[] = [], maxAgeMs = 5 * 60_000): Promise<string[]> {
  const g = globalThis as typeof globalThis & { __pfbotKeyCheck?: KeyCheck; __pfbotKeyChecking?: Map<string, Promise<string[]>> };
  const of = mustHave.join(",");
  const last = g.__pfbotKeyCheck?.of === of ? g.__pfbotKeyCheck : undefined;
  const same = last != null && last.stamp === (await keyFilesStamp());
  if (same && Date.now() - last!.at < maxAgeMs) return last!.problems;
  // Stale: one refresh per wallet set at a time, in the background; a poll gets the last answer now (only the very first
  // one waits). A failed refresh is a problem to show, never an unhandled rejection.
  const running = (g.__pfbotKeyChecking ??= new Map());
  let run = running.get(of);
  if (!run) {
    run = checkKeys(mustHave, PAGE_LOCK_WAIT_MS)
      .catch((err: unknown) =>
        // The lock held (a restore running): the last answer, not a key problem. No answer yet: say it could not run.
        (err as { code?: unknown }).code === LOCK_BUSY && last ? last.problems : [`key check could not run: ${err instanceof Error ? err.message : String(err)}`],
      )
      .finally(() => running.delete(of));
    running.set(of, run);
  }
  // Files unchanged but the answer old: the last one now, refreshed behind. Files changed (a restore, a new wallet):
  // wait for the new answer, at most PAGE_LOCK_WAIT_MS for the lock, so a fixed or broken store shows at once.
  return same ? last!.problems : run;
}
type KeyCheck = { at: number; of: string; stamp: string; problems: string[] };
/** A page's key check waits this long for the lock, not LOCK_WAIT_MS: a poll must not hang the tab. */
const PAGE_LOCK_WAIT_MS = 5_000;

async function checkKeysNow(mustHave: string[]): Promise<string[]> {
  const problems: string[] = [];
  let store: Store | null;
  try {
    store = await load();
  } catch (err) {
    return [`${ACCOUNTS_FILE} cannot be read (${err instanceof Error ? err.message : String(err)}): run scripts/restore-keys.mjs`];
  }
  const logged = await keyLog();
  if (!store) {
    if (await lostStore(logged)) problems.push(`${ACCOUNTS_FILE} is missing but backups exist: run scripts/restore-keys.mjs`);
    return problems.concat(mustHave.map((p) => `bot wallet ${p} has no key in ${ACCOUNTS_FILE}`));
  }
  let key: Buffer;
  try {
    key = keyFor(store);
  } catch (err) {
    return [err instanceof Error ? err.message : String(err)];
  }
  for (const row of store.wallets) if (!opens(row, key)) problems.push(`${row.name} (${row.pubkey}) does not open to its address`);
  const have = new Set(store.wallets.map((w) => w.pubkey));
  for (const l of logged) if (!have.has(l.pubkey)) problems.push(`${l.name} (${l.pubkey}) is in ${KEY_LOG} but not in ${ACCOUNTS_FILE}: run scripts/restore-keys.mjs`);
  for (const p of mustHave) if (!have.has(p)) problems.push(`bot wallet ${p} has no key in ${ACCOUNTS_FILE}`);
  return [...new Set(problems)];
}

/**
 * Wallets in the backups or KEY_LOG but not in the store, each opened with the passphrase (its own salt) so only real,
 * readable keys come back. With write, they are added to the store (sealed under its key) in one locked save.
 */
export async function restoreMissing(write: boolean, withDropped = false): Promise<{ restored: string[]; unreadable: string[]; dropped: string[]; corrupt?: string }> {
  return mutate(async () => {
    // A store that will not parse: restore around it. With write it is moved aside (kept, never deleted) first.
    let store: Store | null = null;
    let corrupt: string | undefined;
    let salvage: { salt: string | null; rows: AccountRow[] } = { salt: null, rows: [] };
    try {
      store = await load();
    } catch {
      corrupt = `${ACCOUNTS_FILE}.corrupt-${stampName()}`;
      salvage = salvageRows(await readFile(ACCOUNTS_FILE, "utf8").catch(() => ""));
    }
    // No usable store: a new one under the salvaged salt (one salt for old and restored keys), built here and not by
    // fresh(), which would swap the process's cached key even on a dry run.
    let key: Buffer;
    if (store) key = keyFor(store);
    else {
      const salt = salvage.salt ?? randomBytes(16).toString("base64");
      key = deriveKey(passphrase(), Buffer.from(salt, "base64"));
      store = { v: 1, salt, check: seal(Buffer.from(CHECK), key), wallets: [] };
    }
    // Rows present but not opening (corrupted bytes) count as missing: a good copy replaces them.
    const broken = new Set(store.wallets.filter((w) => !opens(w, key)).map((w) => w.pubkey));
    const have = new Set(store.wallets.filter((w) => !broken.has(w.pubkey)).map((w) => w.pubkey));
    const found = new Map<string, { name: string; at: number; kp: Keypair; archived?: boolean }>();
    const unreadable = new Set<string>();
    // One scrypt per salt (about 0.1 s each), not one per row.
    const keys = new Map<string, Buffer>([[store.salt, key]]);
    const keyOf = (salt: string) => keys.get(salt) ?? keys.set(salt, deriveKey(passphrase(), Buffer.from(salt, "base64"))).get(salt)!;
    const tryRow = (row: { name: string; pubkey: string; at: number; archived?: boolean } & Sealed, salt: string) => {
      if (have.has(row.pubkey) || found.has(row.pubkey)) return;
      try {
        const kp = Keypair.fromSecretKey(unseal(row, keyOf(salt)));
        if (kp.publicKey.toBase58() !== row.pubkey) throw new Error();
        found.set(row.pubkey, { name: row.name, at: row.at, kp, archived: row.archived });
        unreadable.delete(row.pubkey);
      } catch {
        unreadable.add(row.pubkey);
      }
    };
    const names = (await readdir(BACKUP_DIR).catch(() => [] as string[])).filter(isBackup).sort().reverse();
    for (const n of names) {
      let b: Store | null = null;
      try {
        b = parseStore(await readFile(`${BACKUP_DIR}/${n}`, "utf8"));
      } catch {
        continue; // a torn or unreadable copy: the others still restore
      }
      for (const row of b?.wallets ?? []) tryRow(row, b!.salt);
    }
    // Live key lines, then rows still readable inside a corrupt store (a wallet only it held comes back too).
    const live = new Set((await keyLog()).map((l) => l.pubkey));
    const lines = await keyLines();
    for (const l of lines) if (live.has(l.pubkey)) tryRow(l, l.salt);
    if (salvage.salt) for (const row of salvage.rows) tryRow(row, salvage.salt);
    // Keys only in dropped lines (their save failed, so they were never in the store): restored only when asked
    // (withDropped), as one may still have been funded; otherwise listed, so a dry run is not a failed restore.
    const dropped = new Set<string>();
    for (const l of lines) {
      if (live.has(l.pubkey) || have.has(l.pubkey) || found.has(l.pubkey)) continue;
      if (withDropped) tryRow(l, l.salt);
      else dropped.add(l.pubkey);
    }
    if (write && found.size) {
      const added: AccountRow[] = [];
      // Leave room under MAX_ACCOUNTS for rotation's next wallet: past that, restored wallets come back archived.
      let room = MAX_ACCOUNTS - 1 - activeCount(store);
      for (const [pubkey, f] of found) {
        const old = store.wallets.find((w) => w.pubkey === pubkey);
        if (old) {
          // A broken row: its key replaced in place, name and archived kept.
          Object.assign(old, seal(f.kp.secretKey, key));
          added.push(old);
          continue;
        }
        // A restored name that clashes gets its address tail, so nothing is refused on a name.
        const taken = store.wallets.some((w) => w.name.toLowerCase() === f.name.toLowerCase());
        const archived = Boolean(f.archived) || room <= 0;
        if (!archived) room--;
        const row: AccountRow = { name: (taken ? `${f.name.slice(0, 15)}-${pubkey.slice(0, 8)}` : f.name).slice(0, 24), pubkey, at: f.at, ...(archived ? { archived: true } : {}), ...seal(f.kp.secretKey, key) };
        store.wallets.push(row);
        added.push(row);
      }
      await logKeys(store.salt, added);
      if (corrupt) {
        // The corrupt file copied aside (kept), then the new store written over it in one atomic rename: if that write
        // fails, the corrupt file is still in place, never no store at all. save() would refuse: it cannot parse it.
        await copyFile(ACCOUNTS_FILE, corrupt);
        await chmod(corrupt, 0o600);
        await syncPath(corrupt);
        await writeDurable(ACCOUNTS_FILE, JSON.stringify(store, null, 1));
      } else await save(store);
      await verifySaved([...found.values()].map((f) => f.kp));
    }
    return { restored: [...found.keys()], unreadable: [...unreadable], dropped: [...dropped], ...(corrupt && write && found.size ? { corrupt } : {}) };
  });
}

/** Once at boot: wallets saved before KEY_LOG existed get their line too, so every key has its append-only copy. */
export async function seedKeyLog(): Promise<number> {
  return mutate(async () => {
    const store = await load();
    if (!store) return 0;
    const logged = new Set((await keyLog()).map((l) => l.pubkey));
    const key = keyFor(store);
    // Only rows that open: a corrupted row logged here would look like a good copy and hide that it needs a restore.
    const missing = store.wallets.filter((w) => !logged.has(w.pubkey) && opens(w, key));
    if (missing.length) await logKeys(store.salt, missing);
    return missing.length;
  });
}
