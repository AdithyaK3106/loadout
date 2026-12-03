import { randomBytes } from "node:crypto";
import { lstat, mkdir, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { LoadoutError } from "../../platform/errors";
import { readJsonWithBak, writeJsonAtomic } from "../../platform/fsx";
import { withLock } from "../../platform/locks";
import { hashSource, itemSource } from "../registry/lock";
import { libKey, type Registry, type RegistryItem } from "../types";
import { readTarGz } from "./tar";

export const MAX_LICENSE = 256 * 1024; // license text is metadata the pin cannot vouch for, so it is capped
const MAX_DOWNLOAD = 50 * 1024 * 1024;
const LICENSE_RE = /^(LICENSE|LICENCE|COPYING|UNLICENSE)([-.][\w.-]+)?$/i;
const loopback = (u: URL) => ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname);

// https only; plain http is allowed for loopback so tests can serve archives locally.
// `idleMs` limits silence, not the whole download: a 110 MB binary on a slow link takes minutes (DOGFOOD #80).
export async function fetchBytes(url: string, max = MAX_DOWNLOAD, idleMs = 30_000, headers?: Record<string, string>): Promise<Uint8Array> {
  const u = new URL(url);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && loopback(u))) throw new LoadoutError("LO-506", `refusing non-https url ${u.origin}`, { url });
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  const alive = () => {
    clearTimeout(timer);
    timer = setTimeout(() => abort.abort(new LoadoutError("LO-506", `download stalled for ${idleMs / 1000} s`, { url })), idleMs);
  };
  const get = (to: URL) => (alive(), fetch(to, { signal: abort.signal, redirect: "manual", ...(headers ? { headers } : {}) }));
  // Redirects are followed by hand so a downgrade is refused before the request is made.
  try {
    let res = await get(u);
    for (let hop = 0; res.status >= 300 && res.status < 400; hop++) {
      const loc = res.headers.get("location");
      const next = loc ? new URL(loc, u) : undefined;
      if (!next || hop >= 3) throw new LoadoutError("LO-506", "too many or empty redirects", { url });
      void res.body?.cancel().catch(() => {}); // free the redirect response's socket
      // Loopback http is for tests that serve archives locally: only a request that started on loopback may follow it.
      if (next.protocol !== "https:" && !(next.protocol === "http:" && loopback(next) && loopback(u))) throw new LoadoutError("LO-506", `redirect to non-https url ${next.origin} refused`, { url });
      res = await get(next);
    }
    if (!res.ok || !res.body) throw new LoadoutError("LO-506", `download failed: HTTP ${res.status}`, { url });
    const chunks: Uint8Array[] = [];
    let n = 0;
    for await (const c of res.body as unknown as AsyncIterable<Uint8Array>) {
      alive();
      n += c.length;
      if (n > max) throw new LoadoutError("LO-506", `download over ${max} bytes`, { url });
      chunks.push(c);
    }
    return Buffer.concat(chunks);
  } finally {
    clearTimeout(timer!);
  }
}

export type SyncStatus = "fetched" | "present" | "exists-different" | "no-source";
export interface SyncEnv { base?: string; get?: (url: string) => Promise<Uint8Array> }

// Items from one repo@commit share one download within a sync run. Only the last few archives are kept, so memory stays bounded.
export function memoGet(get: (url: string) => Promise<Uint8Array> = fetchBytes, keep = 3): (url: string) => Promise<Uint8Array> {
  const cache = new Map<string, Promise<Uint8Array>>();
  return (url) => {
    let p = cache.get(url);
    if (!p) {
      p = get(url);
      p.catch(() => cache.delete(url)); // a failure is retried, not remembered
      cache.set(url, p);
      if (cache.size > keep) cache.delete(cache.keys().next().value!);
    }
    return p;
  };
}

export { libKey };
export const libraryJson = (home: string) => join(home, "library", "library.json");

export async function syncItem(home: string, item: RegistryItem, env: SyncEnv = {}): Promise<SyncStatus> {
  const s = item.source;
  const dest = itemSource(home, item);
  if (!s || !dest) return "no-source";
  const have = await hashSource(dest);
  if (have === s.sha256) return "present";
  // F3: never overwrite the user's content. A copy that still equals what was recorded when it was fetched is ours, so a moved pin replaces it.
  const exists = await lstat(dest).then(() => true, () => false);
  if (exists) {
    const rec = (await readJsonWithBak<Record<string, { sha256?: string }>>(libraryJson(home)))?.value?.[item.id]?.sha256;
    if (!have || have !== rec) return "exists-different";
  }
  const gz = await (env.get ?? fetchBytes)(`${env.base ?? "https://codeload.github.com"}/${s.repo}/tar.gz/${s.commit}`);
  let entries;
  try {
    entries = readTarGz(gz, { select: (p) => p === s.path || p.startsWith(`${s.path}/`) || LICENSE_RE.test(p) });
  } catch (e) {
    throw new LoadoutError("LO-507", `bad archive for ${item.id}: ${e instanceof Error ? e.message : e}`, { id: item.id });
  }
  const content = entries.filter((e) => e.path === s.path || e.path.startsWith(`${s.path}/`));
  const found = entries.find((e) => LICENSE_RE.test(e.path))?.data;
  const license = found && found.length <= MAX_LICENSE ? found : undefined;
  if (!content.length) throw new LoadoutError("LO-507", `${s.path} is not in the archive for ${item.id}`, { id: item.id });
  return installContent(home, item, content.map((e) => ({ rel: e.path === s.path ? "" : e.path.slice(s.path.length + 1), data: e.data, mode: e.mode })), license, exists);
}

// rel "" means the item is one file. Hash check, record, license and rename are shared by sync and import.
export async function installContent(home: string, item: RegistryItem, content: { rel: string; data: Uint8Array; mode: number }[], license?: Uint8Array, replace = false): Promise<"fetched"> {
  const s = item.source!;
  const dest = itemSource(home, item)!;
  const lib = join(home, "library");
  await sweepStages(lib);
  const stage = join(lib, `.tmp-${randomBytes(4).toString("hex")}`);
  try {
    const isFile = content.length === 1 && content[0]!.rel === "";
    await mkdir(isFile ? lib : stage, { recursive: true });
    if (isFile) await writeFile(stage, content[0]!.data, { mode: fileMode(content[0]!.mode) });
    else
      for (const e of content) {
        if (!e.rel) throw new LoadoutError("LO-507", `mixed file and folder content for ${item.id}`, { id: item.id });
        const f = join(stage, ...e.rel.split("/"));
        await mkdir(dirname(f), { recursive: true });
        await writeFile(f, e.data, { mode: fileMode(e.mode) });
      }
    const got = await hashSource(stage);
    if (got !== s.sha256) throw new LoadoutError("LO-507", `hash mismatch for ${item.id}: expected ${s.sha256}, got ${got}`, { id: item.id });
    await mkdir(dirname(dest), { recursive: true });
    if (replace) await rm(dest, { recursive: true, force: true }); // only after the new content passed its pin
    // shortcut: rename can replace a file that appeared at dest after the caller's check; the CLI is the only writer.
    await rename(stage, dest);
    // Record after placing, so a failed rename leaves no record; if the record fails the item is taken out again and a rerun retries.
    try {
      await record(home, item, license);
    } catch (e) {
      await rm(dest, { recursive: true, force: true }).catch(() => {});
      throw e;
    }
  } catch (e) {
    await rm(stage, { recursive: true, force: true }).catch(() => {});
    throw e;
  }
  return "fetched";
}

// Owner-exec bit survives (scripts in skills); everything else is the default.
const fileMode = (m: number) => (m & 0o100 ? 0o755 : 0o644);

async function sweepStages(lib: string): Promise<void> {
  for (const n of await readdir(lib).catch(() => [] as string[])) {
    if (!n.startsWith(".tmp-")) continue;
    const age = await stat(join(lib, n)).then((st) => Date.now() - st.mtimeMs, () => 0);
    if (age > 3_600_000) await rm(join(lib, n), { recursive: true, force: true }).catch(() => {});
  }
}

// License text sits beside the item, not inside, so the item's hash stays equal to its pin.
export async function record(home: string, item: RegistryItem, license?: Uint8Array): Promise<void> {
  const s = item.source!;
  const lib = join(home, "library");
  if (license) {
    await mkdir(join(lib, "licenses"), { recursive: true });
    await writeFile(join(lib, "licenses", libKey(item.id)), license);
  }
  await mkdir(lib, { recursive: true });
  await withLock(libraryJson(home), "library", async () => {
    const cur = (await readJsonWithBak<Record<string, unknown>>(libraryJson(home)))?.value ?? {};
    await writeJsonAtomic(libraryJson(home), { ...cur, [item.id]: { commit: s.commit, sha256: s.sha256, license: s.license, fetched_at: new Date().toISOString() } });
  });
}

export async function verifyLibrary(home: string, reg: Registry): Promise<{ id: string; status: "match" | "changed" | "missing" }[]> {
  const out: { id: string; status: "match" | "changed" | "missing" }[] = [];
  for (const item of reg.items.values()) {
    const src = item.source && itemSource(home, item);
    if (!src) continue;
    const h = await hashSource(src);
    out.push({ id: item.id, status: h === null ? "missing" : h === item.source!.sha256 ? "match" : "changed" });
  }
  return out;
}
