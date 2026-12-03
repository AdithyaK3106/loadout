import { lstat, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { LoadoutError } from "../../platform/errors";
import { hashSource, itemSource } from "../registry/lock";
import type { Registry } from "../types";
import { MAX_LICENSE, installContent, libKey, libraryJson, record } from "./fetch";
import { readArchive, writeTar, zstdPack } from "./tar";

const key = libKey;
const MAX_BUNDLE = { maxBytes: 200 * 1024 * 1024, maxEntries: 20000 };

export interface Manifest { schema_version: 1; created_at: string; items: Record<string, { sha256: string; commit: string; license: string }> }

type Collected = { files: { rel: string; data: Buffer; mode: number }[] } | { skip: string };

// Same notion of "content" as treeHash: every non-folder entry counts, so links and special files make the item unexportable.
async function filesOf(root: string): Promise<Collected> {
  if ((await lstat(root)).isFile()) return { files: [{ rel: "", data: await readFile(root), mode: (await stat(root)).mode }] };
  const files: { rel: string; data: Buffer; mode: number }[] = [];
  for (const n of (await readdir(root, { recursive: true })) as string[]) {
    const f = join(root, n);
    const st = await lstat(f);
    if (st.isDirectory()) continue;
    if (st.isSymbolicLink()) return { skip: "contains a link" };
    if (!st.isFile()) return { skip: "contains a special file" };
    files.push({ rel: n.split(/[\\/]/).join("/"), data: await readFile(f), mode: st.mode });
  }
  return { files: files.sort((a, b) => (a.rel < b.rel ? -1 : 1)) };
}

// Writes every item whose library content still matches its pin. Anything else is listed as skipped, with the reason.
export async function exportBundle(home: string, reg: Registry, file: string): Promise<{ exported: string[]; skipped: { id: string; reason: string }[] }> {
  const manifest: Manifest = { schema_version: 1, created_at: new Date().toISOString(), items: {} };
  const files: { path: string; data: Uint8Array; mode?: number }[] = [];
  const skipped: { id: string; reason: string }[] = [];
  let total = 0;
  let count = 0;
  for (const item of [...reg.items.values()].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    const dest = item.source && itemSource(home, item);
    if (!dest || !item.source) continue;
    const have = await hashSource(dest);
    if (have === null) skipped.push({ id: item.id, reason: "not in the library" });
    else if (have !== item.source.sha256) skipped.push({ id: item.id, reason: "content differs from its pin" });
    else {
      const got = await filesOf(dest);
      if ("skip" in got) {
        skipped.push({ id: item.id, reason: got.skip });
        continue;
      }
      // Hash again after reading, so content that changed in between is not bundled under the old pin.
      if ((await hashSource(dest)) !== item.source.sha256) {
        skipped.push({ id: item.id, reason: "content changed during export" });
        continue;
      }
      const lic = await readFile(join(home, "library", "licenses", key(item.id))).catch(() => undefined);
      // The 200 MB cap applies to the unpacked tar, so count each file's 512-byte header and padding too; 1 MB is left for the manifest and end blocks.
      const size = got.files.reduce((n, c) => n + 512 + Math.ceil(c.data.length / 512) * 512, 0) + (lic ? 512 + Math.ceil(lic.length / 512) * 512 : 0);
      if (total + size > MAX_BUNDLE.maxBytes - 1024 * 1024 || count + got.files.length > MAX_BUNDLE.maxEntries) {
        skipped.push({ id: item.id, reason: "bundle size limit reached (import would refuse it)" });
        continue;
      }
      total += size;
      count += got.files.length + 2;
      for (const c of got.files) files.push({ path: c.rel ? `items/${key(item.id)}/${c.rel}` : `items/${key(item.id)}`, data: c.data, mode: c.mode & 0o777 });
      if (lic) files.push({ path: `licenses/${key(item.id)}`, data: lic });
      manifest.items[item.id] = { sha256: item.source.sha256, commit: item.source.commit, license: item.source.license };
    }
  }
  files.unshift({ path: "manifest.json", data: Buffer.from(JSON.stringify(manifest, null, 2)) });
  const tmp = `${file}.tmp`;
  try {
    await writeFile(tmp, zstdPack(writeTar(files)));
    await rename(tmp, file);
  } catch (e) {
    await rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
  return { exported: Object.keys(manifest.items), skipped };
}

export type ImportStatus = "imported" | "present" | "exists-different" | "skipped";

// Trusts nothing in the bundle: each item must be known here, with the same pin, and its content must hash to that pin.
export async function importBundle(home: string, reg: Registry, file: string): Promise<{ id: string; status: ImportStatus; reason?: string }[]> {
  let entries;
  try {
    if ((await stat(file)).size > MAX_BUNDLE.maxBytes) throw new Error("file is larger than the 200 MB bundle limit");
    entries = readArchive(await readFile(file), MAX_BUNDLE);
  } catch (e) {
    throw new LoadoutError("LO-507", `bad bundle ${file}: ${e instanceof Error ? e.message : e}`, { file });
  }
  const raw = entries.find((e) => e.path === "manifest.json");
  let manifest: Manifest;
  try {
    manifest = JSON.parse(new TextDecoder().decode(raw?.data));
    if (manifest.schema_version !== 1 || typeof manifest.items !== "object" || !manifest.items) throw new Error("bad manifest");
  } catch {
    throw new LoadoutError("LO-507", `bundle ${file} has no valid manifest.json`, { file });
  }
  const byKey = new Map<string, typeof entries>();
  for (const e of entries) {
    const m = /^(?:items|licenses)\/([^/]+)/.exec(e.path);
    if (m) (byKey.get(m[1]!) ?? byKey.set(m[1]!, []).get(m[1]!)!).push(e);
  }
  const out: { id: string; status: ImportStatus; reason?: string }[] = [];
  for (const [id, m] of Object.entries(manifest.items)) {
    const item = reg.items.get(id);
    const skip = (reason: string) => out.push({ id, status: "skipped", reason });
    if (!item?.source) {
      skip("not a sourced item in this registry");
      continue;
    }
    if (m?.sha256 !== item.source.sha256) {
      skip("bundle pin differs from this registry's pin");
      continue;
    }
    const dest = itemSource(home, item)!;
    const have = await hashSource(dest);
    const base = `items/${key(id)}`;
    const mineAll = byKey.get(key(id)) ?? [];
    const lic = mineAll.find((e) => e.path === `licenses/${key(id)}` && e.data.length <= MAX_LICENSE)?.data;
    if (have === item.source.sha256) {
      // Content got here some other way: still restore the license and the provenance record if they are missing.
      const rec = (await readFile(libraryJson(home), "utf8").catch(() => "{}")) as string;
      if (!rec.includes(JSON.stringify(id)) || (lic && !(await stat(join(home, "library", "licenses", key(id))).then(() => true, () => false)))) await record(home, item, lic);
      out.push({ id, status: "present" });
      continue;
    }
    if (await lstat(dest).then(() => true, () => false)) {
      out.push({ id, status: "exists-different" });
      continue;
    }
    const mine = mineAll.filter((e) => e.path === base || e.path.startsWith(`${base}/`));
    if (!mine.length) {
      skip("content missing from the bundle");
      continue;
    }
    try {
      await installContent(home, item, mine.map((e) => ({ rel: e.path === base ? "" : e.path.slice(base.length + 1), data: e.data, mode: e.mode })), lic);
      out.push({ id, status: "imported" });
    } catch (e) {
      skip(e instanceof Error ? e.message : String(e));
    }
  }
  return out;
}
