import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, readFile, stat } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { readJsonWithBak, writeJsonAtomic } from "../../platform/fsx";
import { treeHash } from "../../platform/links";
import { agentLibraryFile } from "../activators/agents";
import { libraryDir } from "../activators/skills";
import type { Registry, RegistryItem } from "../types";

export interface Lock { schema_version: 1; built_at: string; items: Record<string, { type: string; sha256: string | null }> }

export const lockFile = (home: string) => join(home, "registry", "registry.lock.json");

// Where an item's content lives in the library. Null for types with no library content (mcp, app, template).
export function itemSource(home: string, item: RegistryItem): string | null {
  switch (item.type) {
    case "skill":
    case "piece":
      return libraryDir(home, item.id);
    case "agent":
      return agentLibraryFile(home, item.id);
    case "mode": {
      const t = (item.activation as { mode?: { text_file?: unknown } }).mode?.text_file;
      if (typeof t !== "string") return null;
      const lib = resolve(home, "library");
      const f = resolve(lib, t);
      const rel = relative(lib, f);
      return rel === "" || rel === ".." || rel.startsWith(".." + sep) ? null : f;
    }
    default:
      return null;
  }
}

// sha256 of a file's bytes, or the tree hash of a folder; null when nothing is there.
export async function hashSource(src: string): Promise<string | null> {
  try {
    if ((await lstat(src)).isSymbolicLink()) return null; // a link could point outside the library
    const st = await stat(src);
    return st.isDirectory() ? await treeHash(src) : createHash("sha256").update(await readFile(src)).digest("hex");
  } catch {
    return null;
  }
}

export async function buildLock(home: string, reg: Registry, now = new Date()): Promise<Lock> {
  const items: Lock["items"] = {};
  const rec = (await readJsonWithBak<Record<string, { sha256?: string }>>(join(home, "library", "library.json")).catch(() => undefined))?.value ?? {};
  for (const item of [...reg.items.values()].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    const src = itemSource(home, item);
    if (!src) continue;
    const got = await hashSource(src);
    // A pinned item locks when its content equals the pin or the hash recorded when it was fetched (a verified older pin); anything else locks null, so a tampered item never becomes verified.
    const ok = !item.source?.sha256 || got === item.source.sha256 || (got !== null && got === rec[item.id]?.sha256);
    items[item.id] = { type: item.type, sha256: ok ? got : null };
  }
  return { schema_version: 1, built_at: now.toISOString(), items };
}

// Writes index.json, then the lock (last, so a crash leaves the old lock). Returns the lock.
export async function writeRegistryFiles(home: string, reg: Registry): Promise<Lock> {
  const lock = await buildLock(home, reg);
  await mkdir(dirname(lockFile(home)), { recursive: true });
  await writeJsonAtomic(join(home, "registry", "index.json"), reg.index);
  await writeJsonAtomic(lockFile(home), lock);
  return lock;
}

// "absent" and "invalid" both mean no verification (fail open), but the caller can tell the user which one it was.
export async function readLock(home: string): Promise<Lock | undefined> {
  return (await readLockState(home)).lock;
}

export async function readLockState(home: string): Promise<{ lock?: Lock; state: "ok" | "absent" | "invalid" }> {
  if (!existsSync(lockFile(home))) return { state: "absent" };
  const v = (await readJsonWithBak<Lock>(lockFile(home)).catch(() => undefined))?.value;
  return v && v.schema_version === 1 && v.items && typeof v.items === "object" ? { lock: v, state: "ok" } : { state: "invalid" };
}

// A mode with its own `mode_text` needs no library file (DOGFOOD #77). Anything at the path, even a link, must still verify.
export async function runsInline(item: RegistryItem, src: string): Promise<boolean> {
  const text = (item.activation as { mode_text?: unknown }).mode_text;
  return item.type === "mode" && !item.source && typeof text === "string" && !!text.trim() && (await lstat(src).then(() => false, (e) => e.code === "ENOENT"));
}

// Splits ids into those whose library content still matches the lock and those that do not.
export async function verifyItems(ids: string[], reg: Registry, lock: Lock | undefined, home: string): Promise<{ ok: string[]; bad: { id: string; reason: string }[] }> {
  const ok: string[] = [];
  const bad: { id: string; reason: string }[] = [];
  for (const id of ids) {
    const item = reg.items.get(id);
    const src = item && itemSource(home, item);
    if (!lock || !src) {
      ok.push(id);
      continue;
    }
    const want = lock.items[id];
    const got = await hashSource(src);
    if (!want) bad.push({ id, reason: "not in lock" });
    else if (want.sha256 === null && (await runsInline(item, src))) ok.push(id);
    else if (got === null) bad.push({ id, reason: "content missing" });
    else if (got !== want.sha256) bad.push({ id, reason: "content changed since build" });
    else ok.push(id);
  }
  return { ok, bad };
}
