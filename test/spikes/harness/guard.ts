import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { writeFileAtomic } from "../../../src/platform/fsx";
import { type Os, pathFor, realOs, resolvePaths } from "../../../src/platform/paths";

export interface GuardDeps {
  readFile(p: string): Promise<string | undefined>;
  readdir(p: string): Promise<string[] | undefined>;
}

// EISDIR: a folder two levels down in skills/ is hashed as "absent" (see snapshot).
const missing = (e: unknown) => ["ENOENT", "ENOTDIR", "EISDIR"].includes((e as NodeJS.ErrnoException)?.code ?? "");

export const guardDeps: GuardDeps = {
  readFile: (p) => readFile(p, "utf8").catch((e) => (missing(e) ? undefined : Promise.reject(e))),
  readdir: (p) => readdir(p).catch((e) => (missing(e) ? undefined : Promise.reject(e))),
};

export type Snapshot = Record<string, string>;

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

function cfgPaths(os: Os): string[] {
  const p = pathFor(os.platform);
  const claude = resolvePaths(os).claude;
  const user = (os.platform === "win32" && os.env.USERPROFILE) || os.homedir;
  return [p.join(user, ".claude.json"), ...(claude !== p.join(user, ".claude") ? [p.join(claude, ".claude.json")] : [])];
}

// Only config-bearing parts are hashed: the developer's live session rewrites projects/, history, todos etc. (RESEARCH Pitfall 1).
export async function snapshot(os: Os = realOs(), deps: GuardDeps = guardDeps): Promise<Snapshot> {
  const p = pathFor(os.platform);
  const claude = resolvePaths(os).claude;
  const user = (os.platform === "win32" && os.env.USERPROFILE) || os.homedir;
  const out: Snapshot = {};

  const hashFile = async (f: string) => {
    const t = await deps.readFile(f);
    out[f] = t === undefined ? "absent" : sha(t);
  };

  for (const n of ["settings.json", "settings.local.json", "CLAUDE.md"]) await hashFile(p.join(claude, n));

  // No recursion: plugins/cache and marketplaces are large and not config.
  const plugins = p.join(claude, "plugins");
  for (const n of ((await deps.readdir(plugins)) ?? []).filter((n) => n.endsWith(".json")).sort()) {
    await hashFile(p.join(plugins, n));
  }

  // Synced plugin manifests and the store listing are plugin state too (D-13).
  const synced = p.join(plugins, "synced");
  for (const n of ((await deps.readdir(synced)) ?? []).sort()) await hashFile(p.join(synced, n, "manifest.json"));
  const store = p.join(plugins, "store");
  const storeNames = await deps.readdir(store);
  out[store + p.sep] = storeNames === undefined ? "absent" : sha([...storeNames].sort().join("\n"));

  for (const d of ["skills", "agents", "commands", "hooks"]) {
    const dir = p.join(claude, d);
    const names = await deps.readdir(dir);
    out[dir + p.sep] = names === undefined ? "absent" : sha([...names].sort().join("\n"));
    // Contents count too: hook scripts, agents, commands and SKILL.md are config.
    // shortcut: only one level into a folder (skills/<name>/*), recurse if a spike can write deeper
    for (const n of names ?? []) {
      const sub = await deps.readdir(p.join(dir, n));
      if (sub === undefined) await hashFile(p.join(dir, n));
      else for (const s of sub) await hashFile(p.join(dir, n, s));
    }
  }

  const cfgFiles = cfgPaths(os);
  for (const f of cfgFiles) {
    const t = await deps.readFile(f);
    let v = "absent";
    if (t !== undefined) {
      try {
        const j = JSON.parse(t) ?? {};
        const projectMcp: Record<string, unknown> = {};
        for (const [k, proj] of Object.entries<any>(j.projects ?? {})) {
          if (proj?.mcpServers !== undefined) projectMcp[k] = proj.mcpServers;
        }
        // shortcut: key order inside a config value counts as a change, sort keys if a reordering ever false-fails a run
        v = sha(JSON.stringify({ mcpServers: j.mcpServers, enabledPlugins: j.enabledPlugins, projectMcp }));
      } catch {
        v = "unparseable";
      }
    }
    out[`${f}#config`] = v;
  }
  return out;
}

export function diff(before: Snapshot, after: Snapshot): string[] {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...keys].filter((k) => before[k] !== after[k]).sort();
}

// Keyed `<claude>/settings.json#enabledPlugins`, `<cfgFile>#enabledPlugins`, `<cfgFile>#mcpServers`; undefined when the file or key is absent.
export type Keys = Record<string, unknown>;

async function readObj(f: string, deps: GuardDeps): Promise<Record<string, unknown> | undefined> {
  const t = await deps.readFile(f);
  if (t === undefined) return undefined;
  try {
    return JSON.parse(t) ?? undefined;
  } catch {
    return undefined;
  }
}

export async function readKeys(os: Os = realOs(), deps: GuardDeps = guardDeps): Promise<Keys> {
  const p = pathFor(os.platform);
  const out: Keys = {};
  const settings = p.join(resolvePaths(os).claude, "settings.json");
  out[`${settings}#enabledPlugins`] = (await readObj(settings, deps))?.enabledPlugins;
  for (const f of cfgPaths(os)) {
    const j = await readObj(f, deps);
    out[`${f}#enabledPlugins`] = j?.enabledPlugins;
    out[`${f}#mcpServers`] = j?.mcpServers;
  }
  return out;
}

// D-13: copy of the keys a spike could clobber (plus reference copies of the plugin files). Never a whole .claude.json.
export async function backupReal(dir: string, os: Os = realOs(), deps: GuardDeps = guardDeps): Promise<string> {
  const p = pathFor(os.platform);
  const claude = resolvePaths(os).claude;
  const plugins = p.join(claude, "plugins");
  const files = [p.join(claude, "settings.json"), p.join(claude, "settings.local.json")];
  for (const n of ((await deps.readdir(plugins)) ?? []).filter((n) => n.endsWith(".json")).sort()) files.push(p.join(plugins, n));
  for (const n of ((await deps.readdir(p.join(plugins, "synced"))) ?? []).sort()) files.push(p.join(plugins, "synced", n, "manifest.json"));
  const reference: Record<string, string | null> = {};
  for (const f of files) reference[f] = (await deps.readFile(f)) ?? null;
  // undefined has no JSON form; null stands for "absent" and restore deletes the key.
  const keys = Object.fromEntries(Object.entries(await readKeys(os, deps)).map(([k, v]) => [k, v ?? null]));
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = p.join(dir, `real-config-${new Date().toISOString().replace(/:/g, "-")}-${randomBytes(3).toString("hex")}.json`);
  await writeFile(file, JSON.stringify({ keys, reference }, null, 2), { mode: 0o600, flag: "wx" });
  return file;
}

// Read-only by construction: it can only use GuardDeps. The user decides about restoring (D-13).
export async function guardTrip(changed: string[], backup: string | undefined, os: Os = realOs(), deps: GuardDeps = guardDeps): Promise<string> {
  const lines = ["changed files:", ...changed.map((c) => `  ${c}`)];
  if (backup) {
    const saved = JSON.parse((await deps.readFile(backup)) ?? "{}").keys ?? {};
    const now = await readKeys(os, deps);
    const keys = Object.keys(saved).filter((k) => !isDeepStrictEqual(now[k] ?? null, saved[k]));
    // WR-03: say exactly what --restore covers, so a trip in a plugin file is never taken as undone.
    const keyFiles = new Set(keys.map((k) => k.slice(0, k.lastIndexOf("#"))));
    const manual = changed.filter((c) => !keyFiles.has(c.replace(/#config$/, "")));
    lines.push(
      "--restore can undo only settings.json#enabledPlugins and .claude.json#enabledPlugins/#mcpServers; changed among those:",
      ...(keys.length ? keys.map((k) => `  ${k}`) : ["  none"]),
      "--restore does NOT undo anything else: other keys in those files, projects[*].mcpServers in .claude.json, plugin files, skills, agents, commands, hooks or CLAUDE.md.",
      ...(manual.length ? ["fix these by hand (old settings and plugin files are in the backup's \"reference\" section; projects[*].mcpServers is not backed up):", ...manual.map((c) => `  ${c}`)] : []),
      `backup (holds plaintext secrets from your config; delete it when done): ${backup}`,
      ...(keys.length ? [`to undo the keys above: bun run spike --restore ${backup} (prints a diff; add --yes to write)`] : []),
    );
  } else lines.push("no backup was taken for this spike");
  return lines.join("\n");
}

// CR-03: an absent file reads as {}, but one that does not parse or is not an object is never rewritten.
async function readForRestore(f: string, backup: string): Promise<{ text: string | undefined; obj: Record<string, unknown> }> {
  const t = await guardDeps.readFile(f);
  if (t === undefined) return { text: t, obj: {} };
  let j: unknown;
  try {
    j = JSON.parse(t);
  } catch {}
  if (!j || typeof j !== "object" || Array.isArray(j)) throw new Error(`${f} is not a JSON object; nothing was written. Fix it, or restore by hand from ${backup}`);
  return { text: t, obj: j as Record<string, unknown> };
}

// WR-10: the backup holds plaintext secrets, so a clean check deletes it; a trip keeps it and returns the report.
export async function guardAfter(before: Snapshot, backup: string | undefined, os: Os = realOs(), deps: GuardDeps = guardDeps): Promise<string | undefined> {
  const changed = diff(before, await snapshot(os, deps));
  if (changed.length) return guardTrip(changed, backup, os, deps);
  if (backup) await rm(backup, { force: true });
}

// Only run by the user via `bun run spike --restore <backup> [--yes]`. Merges single keys, never a whole file.
// WR-02: without write it only logs the diff; returns the keys that differ (written only when write is true).
export async function restoreReal(file: string, os: Os = realOs(), log: (line: string) => void = console.log, write = false): Promise<string[]> {
  const saved: Record<string, unknown> = JSON.parse(await readFile(file, "utf8")).keys ?? {};
  const allowed = Object.keys(await readKeys(os)); // never write a path the backup file merely names
  const objs = new Map<string, { text: string | undefined; obj: Record<string, unknown> }>();
  const written: string[] = [];
  const fileOf = (k: string) => k.slice(0, k.lastIndexOf("#"));
  for (const [k, want] of Object.entries(saved)) {
    if (!allowed.includes(k)) {
      log(`${k}: not a config key of this machine, skipped`);
      continue;
    }
    const f = fileOf(k);
    const name = k.slice(k.lastIndexOf("#") + 1);
    if (!objs.has(f)) objs.set(f, await readForRestore(f, file));
    const cur = objs.get(f)!.obj;
    if (isDeepStrictEqual(cur[name] ?? null, want)) continue;
    log(`${k}: current ${JSON.stringify(cur[name])} -> backup ${JSON.stringify(want ?? undefined)}`);
    if (want === null) delete cur[name];
    else cur[name] = want;
    written.push(k);
  }
  if (!write) return written;
  // Every target file was read and validated above. A live Claude Code session rewrites .claude.json, so re-check all of them before the first write.
  const files = [...new Set(written.map(fileOf))];
  for (const f of files) {
    if ((await guardDeps.readFile(f)) !== objs.get(f)!.text) throw new Error(`${f} changed while restoring (is Claude Code still running?); nothing was written`);
  }
  for (const f of files) await writeFileAtomic(f, JSON.stringify(objs.get(f)!.obj, null, 2) + "\n");
  return written;
}
