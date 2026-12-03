import { copyFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { type Os, projectRoot, resolvePaths } from "../../platform/paths";
import { readControls, setCatalog } from "../controls";
import { syncItem } from "../library/fetch";
import { migratePlugin, restorePlugin } from "../plugins/migrate";
import { adoptSkill } from "../plugins/skills";
import { registryDirFor } from "../registry/dirs";
import { loadRegistry, userItemsDir } from "../registry/load";
import { writeRegistryFiles } from "../registry/lock";
import type { Registry } from "../types";
import type { Choice } from "./choices";
import type { Run } from "./history";

export const message = (e: unknown) => (e instanceof Error ? e.message : String(e)).replace(/^LO-\d+ \w+: /, "");
export interface Plan { adopt: Choice[]; undo: Choice[]; catalog?: { off: string[]; added: string[]; removed: string[] } }
export interface Applied { failed: number; adopted: number; notes: string[]; errors: string[]; mismatched: string[]; run: Run }

const ticked = (c: Choice) => (c.children ? c.children.filter((k) => k.on).map((k) => k.id) : []);

// What differs between the ticks and what loadout manages today. A changed set of skills in an adopted plugin is undone, then adopted again.
export function planChanges(rows: Choice[]): Plan {
  const plan: Plan = { adopt: [], undo: [] };
  for (const c of rows) {
    if (c.kind === "catalog") continue;
    const redo = c.on && c.was && c.kind === "plugin" && !!c.children && ticked(c).join() !== [...c.wasSkills].sort().join();
    if (c.was && (!c.on || redo)) plan.undo.push(c);
    if (c.on && (!c.was || redo)) plan.adopt.push(c);
  }
  const cat = rows.filter((c) => c.kind === "catalog");
  const added = cat.filter((c) => c.on && !c.was).map((c) => c.key);
  const removed = cat.filter((c) => !c.on && c.was).map((c) => c.key);
  if (added.length || removed.length) plan.catalog = { off: cat.filter((c) => !c.on).map((c) => c.key), added, removed };
  return plan;
}

async function backup(os: Os, now: Date): Promise<void> {
  const { home, claude, project } = resolvePaths(os);
  const dir = join(home, "backups", `add-${now.toISOString().replace(/[:.]/g, "-")}`);
  const files = [["settings.json", join(claude, "settings.json")], ["project-settings.local.json", join(await projectRoot(project, claude), ".claude", "settings.local.json")]] as const;
  await mkdir(dir, { recursive: true, mode: 0o700 });
  for (const [name, file] of files) await copyFile(file, join(dir, name)).catch(() => {});
}

type Attempt = (label: string, fn: () => Promise<unknown>) => Promise<boolean>;

export async function fetchItems(os: Os, reg: Registry, ids: string[], attempt: Attempt): Promise<void> {
  const { home } = resolvePaths(os);
  for (const id of ids) {
    const item = reg.items.get(id);
    if (item?.source) await attempt(id, () => syncItem(home, item, { base: os.env.LOADOUT_TARBALL_BASE }));
  }
  await attempt("registry", async () => writeRegistryFiles(home, await loadRegistry(registryDirFor(os, home), userItemsDir(home))));
}

// Each item on its own: one that fails is reported and left as it was, the rest go on. The caller records `run`.
export async function applyChanges(os: Os, p: Plan): Promise<Applied> {
  const paths = resolvePaths(os);
  const notes: string[] = [];
  const errors: string[] = [];
  const mismatched: string[] = [];
  let adopted = 0;
  const attempt: Attempt = async (label, fn) => {
    try {
      await fn();
      return true;
    } catch (e) {
      errors.push(`${label}: ${message(e)}`);
      if (/hash mismatch/.test(message(e))) mismatched.push(label);
      return false;
    }
  };
  if (p.undo.length || p.adopt.length) await backup(os, new Date());
  const stuck = new Set<string>();
  const run: Run = { at: new Date().toISOString(), adopted: [], undone: [] };
  for (const c of p.undo) {
    const ok = await attempt(c.label, async () => {
      if ((await restorePlugin(paths, os, c.key)).synced) notes.push(`${c.label}: loadout's copies are gone; switch it back on in claude.ai`);
    });
    if (!ok) stuck.add(c.key);
    else run.undone.push(c.key);
  }
  // Adopting again over a failed undo would orphan the earlier copies.
  for (const c of p.adopt.filter((a) => !stuck.has(a.key))) {
    const ok = await attempt(c.label, async () => {
      // The user saw what it loses on the screen (or in the plan).
      if (c.kind === "plugin") await migratePlugin(paths, os, c.key, { force: true, off: true, ...(c.children ? { skills: ticked(c) } : {}) });
      else if (c.kind === "skill" && c.skill) await adoptSkill(paths, os, c.skill);
    });
    if (ok) (adopted++, run.adopted.push(c.key));
  }
  if (p.catalog) {
    const { off, added, removed } = p.catalog;
    await attempt("catalog", () => setCatalog(paths.home, off));
    const reg = await loadRegistry(registryDirFor(os, paths.home), userItemsDir(paths.home));
    await fetchItems(os, reg, added, attempt);
    // Content that does not match its pin is never switched on.
    if (mismatched.length) await setCatalog(paths.home, [...((await readControls(paths.home)).catalogOff ?? []), ...mismatched]);
    const kept = added.filter((id) => !mismatched.includes(id));
    if (kept.length || removed.length) run.catalog = { added: kept, removed };
  }
  return { failed: errors.length, adopted, notes, errors, mismatched, run };
}

export const changedSomething = (r: Run) => !!(r.adopted.length || r.undone.length || r.catalog || r.set || r.items?.length || r.fix || r.update);
