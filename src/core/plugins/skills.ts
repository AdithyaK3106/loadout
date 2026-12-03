import { libKey } from "../types";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, readdir, realpath, rm, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { LoadoutError } from "../../platform/errors";
import { readJsonWithBak, writeJsonAtomic } from "../../platform/fsx";
import type { Os } from "../../platform/paths";
import { cardDir } from "../cards/store";
import { setTrust } from "../controls";
import { registryDirFor } from "../registry/dirs";
import { loadRegistry, userItemsDir } from "../registry/load";
import { writeRegistryFiles } from "../registry/lock";
import { clean, copySkill, readSettingsFile, type Record_, restorePlugin, setEntry, skillDescription, slug, stateFile, type Switch } from "./migrate";

// Skills the user installed themself (npx installers write here), outside any plugin.
export interface LocalSkill { name: string; dir: string; description: string; scope: "user" | "project"; project?: string }
interface Paths { home: string; claude: string }

const OWN = /^(load|loadout-.*|lo-.*|synced)$/;

export const skillKey = (s: Pick<LocalSkill, "name" | "scope" | "project">) => (s.scope === "user" ? `skill:user:${s.name}` : `skill:project:${resolve(s.project!)}:${s.name}`);

async function scanDir(dir: string, scope: LocalSkill["scope"], describe: boolean, project?: string): Promise<LocalSkill[]> {
  const out: LocalSkill[] = [];
  for (const name of (await readdir(dir).catch(() => [] as string[])).sort()) {
    if (OWN.test(name) || name.startsWith(".")) continue;
    const at = join(dir, name);
    // stat follows a link: npx tools link a skill folder in from elsewhere.
    if (!(await stat(join(at, "SKILL.md")).then((x) => x.isFile(), () => false))) continue;
    out.push({ name, dir: at, description: describe ? await skillDescription(join(at, "SKILL.md")) : "", scope, ...(project ? { project } : {}) });
  }
  return out;
}

export async function listLocalSkills(claude: string, project?: string, describe = true): Promise<LocalSkill[]> {
  const mine = resolve(claude, "skills");
  const theirs = project ? resolve(project, ".claude", "skills") : undefined;
  return [...(await scanDir(mine, "user", describe)), ...(theirs && theirs !== mine ? await scanDir(theirs, "project", describe, resolve(project!)) : [])];
}

export function localId(s: LocalSkill): string {
  const name = slug(s.name);
  if (!name) throw new LoadoutError("LO-101", `skill name that cannot be used: ${s.name.slice(0, 60)}`);
  const area = s.scope === "user" ? "user" : `${slug(basename(s.project!)) || "project"}-${areaHash(s.project!)}`;
  return `local/${area}/${name}`;
}

const areaHash = (project: string) => createHash("sha256").update(resolve(project)).digest("hex").slice(0, 6);

// A project's skill is only used in that project (or a folder inside it); everything else is used everywhere.
export function inProject(id: string, dir: string): boolean {
  const m = /^local\/(?!user\/)[a-z0-9-]*-([0-9a-f]{6})\//.exec(id);
  if (!m) return true;
  for (let d = resolve(dir); ; d = dirname(d)) {
    if (areaHash(d) === m[1]) return true;
    if (dirname(d) === d) return false;
  }
}

export async function adoptSkill(p: Paths, os: Os, s: LocalSkill, now = new Date()): Promise<{ key: string; id: string }> {
  const key = skillKey(s);
  const id = localId(s);
  const lib = libKey(id);
  const file = s.scope === "project" ? join(s.project!, ".claude", "settings.local.json") : undefined;
  const settingsPath = file ?? join(p.claude, "settings.json");
  const settings = await readSettingsFile(settingsPath); // before anything is copied
  const rec = ((await readJsonWithBak<Record_>(stateFile(p.home)).catch(() => undefined))?.value ?? {}) as Record_;
  const clash = Object.entries(rec).find(([k, r]) => k !== key && r.items.includes(id));
  if (clash) throw new LoadoutError("LO-101", `${s.name} cannot be told apart from ${clash[0]}`);
  await mkdir(userItemsDir(p.home), { recursive: true });
  const dst = join(p.home, "library", lib);
  const fresh = !existsSync(dst);
  const yaml = join(userItemsDir(p.home), `${lib}.yaml`);
  try {
    // The folder itself may be a link (copied through); links inside it are still refused.
    const src = (await lstat(s.dir)).isSymbolicLink() ? await realpath(s.dir) : s.dir;
    await mkdir(join(p.home, "library"), { recursive: true });
    await copySkill(src, dst);
    await rm(cardDir(p.home, id), { recursive: true, force: true });
    const words = slug(s.name).split("-");
    await Bun.write(yaml, Bun.YAML.stringify({
      id, type: "skill", name: clean(s.name, 60), summary: s.description || `Your skill ${s.name}`,
      aliases: [slug(s.name)], tags: words.filter((w) => w.length > 2).slice(0, 6), stacks: ["any"], phases: [], triggers: words.filter((w) => w.length > 3),
      trust: "community", tier: "dormant", activation: { skill: { path: lib } },
    }, null, 2));
    const earlier = rec[key];
    const sw: Switch = { field: "skillOverrides", key: s.name, ...(file ? { file } : {}) };
    sw.before = earlier?.switch ? earlier.switch.before : (settings.skillOverrides as Record<string, unknown> | undefined)?.[s.name];
    rec[key] = { previous: true, switch: sw, items: [id], at: now.toISOString() };
    await mkdir(join(p.home, "state"), { recursive: true });
    await writeJsonAtomic(stateFile(p.home), rec); // the undo record comes before the switch
    await setTrust(p.home, id, true);
    await setEntry(settingsPath, "skillOverrides", s.name, "off");
  } catch (e) {
    if (fresh) {
      await rm(dst, { recursive: true, force: true }).catch(() => {});
      await rm(yaml, { force: true }).catch(() => {});
      delete rec[key];
      await writeJsonAtomic(stateFile(p.home), rec).catch(() => {});
    }
    throw e;
  }
  await writeRegistryFiles(p.home, await loadRegistry(registryDirFor(os, p.home), userItemsDir(p.home)));
  return { key, id };
}

// Undo is the same for plugins and skills: one record, one settings entry.
export const restoreSkill = async (p: Paths, os: Os, key: string): Promise<void> => void (await restorePlugin(p, os, key));
