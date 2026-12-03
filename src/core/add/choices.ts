import { join } from "node:path";
import { existsSync } from "node:fs";
import { readJsonWithBak } from "../../platform/fsx";
import { type Os, projectRoot, resolvePaths } from "../../platform/paths";
import { readControls, selected } from "../controls";
import { clean, idOf, listPlugins, type PluginInfo, type Record_, stateFile, SYNCED_SKILLS } from "../plugins/migrate";
import { listLocalSkills, type LocalSkill, skillKey } from "../plugins/skills";
import { registryDirFor } from "../registry/dirs";
import { loadRegistry } from "../registry/load";
import { readSeen } from "./seen";

// One thing that can be switched on or off, plus what is true now: `on` is what is proposed, `was` what loadout manages today.
export interface Row { id: string; group: string; label: string; note?: string; warn?: string; on: boolean; children?: { id: string; label: string; on: boolean }[] }
export type Choice = Row & { was: boolean; extras?: string[] } & (
  | { kind: "plugin"; key: string; wasSkills: string[] }
  | { kind: "skill"; key: string; skill?: LocalSkill }
  | { kind: "catalog"; key: string }
);

const GROUPS = ["Your plugins", "claude.ai skills", "Your skills", "Loadout catalog"];

export async function listChoices(os: Os): Promise<Choice[]> {
  const paths = resolvePaths(os);
  const { home, claude } = paths;
  const seen = await readSeen(home);
  const isNew = (id: string) => !seen?.has(id);
  const record = ((await readJsonWithBak<Record_>(stateFile(home)).catch(() => undefined))?.value ?? {}) as Record_;
  const out: Choice[] = [];

  const plugins = await listPlugins(paths);
  const gone: PluginInfo[] = Object.keys(record).filter((k) => !k.startsWith("skill:") && !plugins.some((p) => p.key === k)).map((key) => ({ key, enabled: false, skills: [], extras: [] }));
  for (const p of [...plugins, ...gone]) {
    const rec = record[p.key];
    if (!rec && !p.skills.length) continue;
    const off = !rec && !p.enabled;
    const id = `plugin:${p.key}`;
    const name = p.key.slice(0, p.key.lastIndexOf("@"));
    const group = p.key.endsWith(`@${SYNCED_SKILLS}`) ? "claude.ai skills" : "Your plugins";
    // claude.ai's own skills include app features (computer use, docs): never ticked for the user.
    const on = !!rec || (!off && isNew(id) && !p.extras.length && group === "Your plugins");
    const children = p.skills.map((s) => s.name).sort().map((s) => ({ id: s, label: clean(s, 60), on: rec ? rec.items.includes(idOf(p.key, s)?.id ?? "") : on }));
    out.push({
      id, kind: "plugin", key: p.key, group, label: clean(name, 60), on, was: !!rec,
      wasSkills: rec ? children.filter((c) => c.on).map((c) => c.id) : [],
      note: `${p.skills.length || rec?.items.length || 0} skill${(p.skills.length || rec?.items.length) === 1 ? "" : "s"}${off ? ", off" : ""}`,
      ...(p.extras.length && !off ? { warn: `loses: ${p.extras.join(", ")}`, extras: p.extras } : {}),
      ...(children.length > 1 ? { children } : {}),
    });
  }

  const root = await projectRoot(paths.project, claude);
  const local = await listLocalSkills(claude, root);
  for (const s of local) {
    const key = skillKey(s);
    const settingsOf = s.scope === "user" ? join(claude, "settings.json") : join(root, ".claude", "settings.local.json");
    const overrides = (await readJsonWithBak<{ skillOverrides?: Record<string, unknown> }>(settingsOf).catch(() => undefined))?.value?.skillOverrides;
    const off = !record[key] && overrides?.[s.name] === "off";
    // One override covers a folder name in every scope.
    const shared = local.some((o) => o !== s && o.name === s.name);
    out.push({ id: key, kind: "skill", key, skill: s, group: "Your skills", label: clean(s.name, 60), note: `${s.scope === "user" ? "user" : "this project"}${off ? ", off" : ""}`, on: !!record[key] || (!off && !shared && isNew(key)), was: !!record[key], ...(shared && !record[key] ? { warn: `also hides the other skill named ${clean(s.name, 60)}`, extras: ["the other skill of this name"] } : {}) });
  }
  // Adopted user skills whose folder has since gone still need a way to be undone.
  for (const key of Object.keys(record).filter((k) => k.startsWith("skill:user:") && !local.some((s) => skillKey(s) === k)))
    out.push({ id: key, kind: "skill", key, group: "Your skills", label: key.slice("skill:user:".length), note: "user", on: true, was: true });

  const controls = await readControls(home);
  // Someone who already used loadout keeps what they have: only a fresh install leaves servers and modes unticked.
  const used = existsSync(join(home, "events"));
  const reg = await loadRegistry(registryDirFor(os, home));
  for (const item of reg.items.values()) {
    const id = `cat:${item.id}`;
    const quiet = item.type === "mcp" || item.type === "mode";
    const was = selected(controls, item);
    out.push({
      id, kind: "catalog", key: item.id, group: "Loadout catalog", label: item.id, note: item.type, was,
      on: controls.catalogOff || used ? was : !quiet,
      ...(item.type === "mcp" ? { warn: "downloads and runs a server" } : {}),
    });
  }
  return out.sort((a, b) => GROUPS.indexOf(a.group) - GROUPS.indexOf(b.group));
}
