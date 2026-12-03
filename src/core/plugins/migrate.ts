import { libKey } from "../types";
import { existsSync } from "node:fs";
import { cp, lstat, mkdir, readdir, readFile, realpath, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, join, relative, isAbsolute } from "node:path";
import { LoadoutError } from "../../platform/errors";
import { readJsonWithBak, writeFileAtomic, writeJsonAtomic } from "../../platform/fsx";
import { forgetItems } from "../activators/skills";
import { cardDir } from "../cards/store";
import { setTrust } from "../controls";
import { loadRegistry, userItemsDir } from "../registry/load";
import { writeRegistryFiles } from "../registry/lock";
import { registryDirFor } from "../registry/dirs";
import type { Os } from "../../platform/paths";

// FR-I3: move a plugin's skills into the loadout library as dormant registry items and switch the plugin off,
// so its skill descriptions stop filling every session. Always explicit (named plugins), always reversible.
export const PLUGIN_KEY = /^[A-Za-z0-9._-]{1,60}@[A-Za-z0-9._-]{1,60}$/;
const MAX_FILES = 500;
const MAX_BYTES = 20 * 1024 * 1024;

export interface PluginSkill { name: string; dir: string; description: string }
// extras: what else the plugin provides (commands, agents, hooks, MCP servers). Switching the plugin off would remove those too.
// synced: the plugin comes from the user's claude.ai account (<claude>/plugins/synced); switching one off is a local settings entry.
export interface PluginInfo { key: string; enabled: boolean; installPath?: string; skills: PluginSkill[]; extras: string[]; synced?: boolean }
interface Paths { home: string; claude: string }
export const stateFile = (home: string) => join(home, "state", "plugins-migrated.json");
// switch: the one settings entry migrate wrote, and what was there before (absent = no entry).
// file: only for a project skill; everything else is in the user's settings.json.
export interface Switch { field: "enabledPlugins" | "skillOverrides"; key: string; before?: unknown; file?: string }
// previous "synced" without a switch is a 0.2.0 record: that version asked the user to switch the plugin off themself.
export type Record_ = Record<string, { previous: boolean | "synced"; switch?: Switch; items: string[]; at: string }>;

// A settings file that does not parse, or that its owner made read-only, is never rewritten (a rename would silently replace it).
export async function readSettingsFile(file: string): Promise<Record<string, unknown>> {
  const mode = await stat(file).then((s) => s.mode, () => undefined);
  if (mode !== undefined && !(mode & 0o200)) throw new LoadoutError("LO-101", `${file} is read-only: nothing was changed`, { path: file });
  const text = await readFile(file, "utf8").catch((e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT") return "";
    throw e;
  });
  if (!text.trim()) return {};
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new LoadoutError("LO-101", `${file} is not valid JSON: fix it first (nothing was changed)`, { path: file });
  }
}

// Writes one entry, or removes it when `value` is undefined. No .bak beside it: in a project that copy is not gitignored,
// and `loadout ai add` keeps its own backup in the data folder.
export async function setEntry(file: string, field: Switch["field"], key: string, value: unknown): Promise<void> {
  if (value === undefined && !existsSync(file)) return; // a project that has gone is not recreated
  await mkdir(dirname(file), { recursive: true });
  // shortcut: no lock (it would leave a lock folder in the user's project); read right before the write to keep the race window small.
  const settings = await readSettingsFile(file);
  const map = { ...(settings[field] as Record<string, unknown> | undefined) };
  if (value === undefined) delete map[key];
  else map[key] = value;
  const next: Record<string, unknown> = { ...settings, [field]: map };
  if (!Object.keys(map).length) delete next[field];
  await writeFileAtomic(file, `${JSON.stringify(next, null, 2)}\n`);
}

// Account plugins are switched off the way /plugin does it (DOGFOOD #56): the claude.ai account is never touched.
function switchFor(info: PluginInfo): Switch {
  const [name, market] = info.key.split("@") as [string, string];
  if (market === SYNCED_SKILLS) return { field: "skillOverrides", key: `${SYNCED_SKILLS}:${name}` };
  return { field: "enabledPlugins", key: info.synced ? `${name}@synced` : info.key };
}

export const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
export const clean = (s: string, n: number) => s.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, n);
const inside = (root: string, p: string) => {
  const r = relative(root, p);
  return r !== ".." && !r.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) && !isAbsolute(r);
};

export async function skillDescription(file: string): Promise<string> {
  try {
    const text = (await readFile(file, "utf8")).replace(/\r\n/g, "\n");
    const m = /^---\n([\s\S]*?)\n---/.exec(text);
    const fm = m ? (Bun.YAML.parse(m[1]!) as { description?: unknown } | null) : null;
    return typeof fm?.description === "string" ? clean(fm.description, 110) : "";
  } catch {
    return "";
  }
}

// `project` adds the project's .claude/settings.json and settings.local.json (later files win); only the user's own plugins can be migrated, so migrate passes none.
async function enabledMap(claude: string, project?: string): Promise<Record<string, unknown>> {
  const files = [join(claude, "settings.json"), ...(project ? [join(project, ".claude", "settings.json"), join(project, ".claude", "settings.local.json")] : [])];
  const enabledPlugins: Record<string, unknown> = {};
  for (const f of files) Object.assign(enabledPlugins, (await readJsonWithBak<{ enabledPlugins?: Record<string, unknown> }>(f).catch(() => undefined))?.value?.enabledPlugins);
  return enabledPlugins;
}
// Names (before "@") of the plugins enabled for this project.
export const enabledPluginNames = async (claude: string, project?: string) =>
  Object.entries(await enabledMap(claude, project)).filter(([k, v]) => v === true && PLUGIN_KEY.test(k)).map(([k]) => k.split("@")[0]!);

export async function listPlugins({ claude }: Paths, project?: string, describe = true): Promise<PluginInfo[]> {
  const enabledPlugins = await enabledMap(claude, project);
  const settings = { enabledPlugins };
  const installed = (await readJsonWithBak<{ plugins?: Record<string, { scope?: string; installPath?: string }[]> }>(join(claude, "plugins", "installed_plugins.json")).catch(() => undefined))?.value?.plugins ?? {};
  const out: PluginInfo[] = [];
  for (const [key, enabled] of Object.entries(settings?.enabledPlugins ?? {})) {
    if (!PLUGIN_KEY.test(key) || key.endsWith("@synced")) continue; // account plugins: listSynced reads these
    const rec = (installed[key] ?? []).find((r) => r.scope === "user") ?? installed[key]?.[0];
    const skills: PluginSkill[] = [];
    const extras: string[] = [];
    let installPath: string | undefined;
    try {
      const root = await realpath(join(claude, "plugins"));
      installPath = rec?.installPath ? await realpath(rec.installPath) : undefined;
      if (installPath && inside(root, installPath)) await scan(installPath, skills, extras, describe);
      else installPath = undefined;
    } catch {}
    out.push({ key, enabled: enabled === true, installPath, skills, extras });
  }
  return [...out, ...(await listSynced(claude, enabledPlugins, describe)), ...(await listSyncedSkills(claude, describe))];
}

// DOGFOOD #49: standalone skills synced from claude.ai (<claude>/skills/synced/<account>/<skill>, shown as `anthropic-skills:<skill>`).
// Each one is its own one-skill entry, so the user migrates only the ones they want; only claude.ai or /skills can switch one off.
export const SYNCED_SKILLS = "anthropic-skills";
async function listSyncedSkills(claude: string, describe: boolean): Promise<PluginInfo[]> {
  const out: PluginInfo[] = [];
  const root = await realpath(join(claude, "skills", "synced")).catch(() => undefined);
  if (!root) return out;
  for (const acct of await readdir(root, { withFileTypes: true }).catch(() => [])) {
    if (!acct.isDirectory()) continue;
    const m = (await readJsonWithBak<{ skills?: { name?: unknown }[] }>(join(root, acct.name, "manifest.json")).catch(() => undefined))?.value;
    for (const sk of m?.skills ?? []) {
      const key = `${String(sk.name)}@${SYNCED_SKILLS}`;
      if (!PLUGIN_KEY.test(key) || out.some((o) => o.key === key)) continue;
      const dir = await realpath(join(root, acct.name, String(sk.name))).catch(() => undefined);
      if (!dir || !inside(root, dir) || !(await lstat(join(dir, "SKILL.md")).then((x) => x.isFile(), () => false))) continue;
      out.push({ key, enabled: true, installPath: dir, skills: [{ name: String(sk.name), dir, description: describe ? await skillDescription(join(dir, "SKILL.md")) : "" }], extras: [], synced: true });
    }
  }
  return out;
}

async function scan(installPath: string, skills: PluginSkill[], extras: string[], describe: boolean): Promise<void> {
  for (const e of await readdir(join(installPath, "skills"), { withFileTypes: true }).catch(() => [])) {
    const dir = join(installPath, "skills", e.name);
    if (e.isDirectory() && (await lstat(join(dir, "SKILL.md")).then((s) => s.isFile(), () => false))) skills.push({ name: e.name, dir, description: describe ? await skillDescription(join(dir, "SKILL.md")) : "" });
  }
  for (const x of ["commands", "agents", "hooks", ".mcp.json"]) if (await lstat(join(installPath, x)).then(() => true, () => false)) extras.push(x.replace(/^\./, ""));
  // A manifest can declare the same things inline.
  const manifest = (await readJsonWithBak<Record<string, unknown>>(join(installPath, ".claude-plugin", "plugin.json")).catch(() => undefined))?.value ?? {};
  for (const [field, name] of [["commands", "commands"], ["agents", "agents"], ["hooks", "hooks"], ["mcpServers", "mcp.json"], ["outputStyles", "output styles"], ["lspServers", "language servers"]] as const)
    if (manifest[field] && !extras.includes(name)) extras.push(name);
}

// Plugins synced from the user's claude.ai account: <claude>/plugins/synced/<account>/manifest.json lists them (name, marketplaceName).
// `/plugin` switches one off locally as enabledPlugins["<name>@synced"] = false, leaving the account manifest unchanged (DOGFOOD #56).
async function listSynced(claude: string, enabledPlugins: Record<string, unknown>, describe: boolean): Promise<PluginInfo[]> {
  const out: PluginInfo[] = [];
  const base = join(claude, "plugins", "synced");
  const root = await realpath(base).catch(() => undefined);
  if (!root) return out;
  for (const acct of await readdir(root, { withFileTypes: true }).catch(() => [])) {
    if (!acct.isDirectory()) continue;
    const m = (await readJsonWithBak<{ plugins?: { name?: unknown; marketplaceName?: unknown; installationPreference?: unknown }[] }>(join(root, acct.name, "manifest.json")).catch(() => undefined))?.value;
    for (const pl of m?.plugins ?? []) {
      const key = `${String(pl.name)}@${String(pl.marketplaceName)}`;
      if (!PLUGIN_KEY.test(key) || out.some((o) => o.key === key)) continue;
      const dir = await realpath(join(root, acct.name, String(pl.name))).catch(() => undefined);
      if (!dir || !inside(root, dir)) continue;
      const info: PluginInfo = { key, enabled: pl.installationPreference !== "disabled" && enabledPlugins[`${String(pl.name)}@synced`] !== false, installPath: dir, skills: [], extras: [], synced: true };
      await scan(dir, info.skills, info.extras, describe);
      out.push(info);
    }
  }
  return out;
}

// Checks a skill folder (no links, within the caps), then copies it next to its destination and renames it into place,
// so a failure never leaves a half-copied library folder or deletes a good one first.
export async function copySkill(src: string, dst: string): Promise<void> {
  let files = 0;
  let bytes = 0;
  const check = async (dir: string): Promise<void> => {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      const st = await lstat(p);
      if (st.isSymbolicLink()) throw new LoadoutError("LO-504", `${p} is a link: not migrated`, { path: p });
      if (st.isDirectory()) await check(p);
      else if (st.isFile() && (++files > MAX_FILES || (bytes += st.size) > MAX_BYTES)) throw new LoadoutError("LO-504", `${basename(src)} is too large to migrate`, { path: src });
    }
  };
  await check(src);
  const tmp = `${dst}.tmp-${process.pid}`;
  await rm(tmp, { recursive: true, force: true });
  try {
    await cp(src, tmp, { recursive: true, verbatimSymlinks: true });
    await check(tmp); // what was copied, not what was there a moment ago
    // The old copy is moved aside, not deleted first: a crash or failed rename never loses both.
    const old = `${dst}.old-${process.pid}`;
    await rm(old, { recursive: true, force: true });
    const moved = await rename(dst, old).then(() => true, () => false);
    try {
      await rename(tmp, dst);
    } catch (e) {
      if (moved) await rename(old, dst).catch(() => {});
      throw e;
    }
    await rm(old, { recursive: true, force: true }).catch(() => {});
  } catch (e) {
    await rm(tmp, { recursive: true, force: true }).catch(() => {});
    throw e;
  }
}

export interface MigrateResult { plugin: string; items: string[] }

// Ids carry the marketplace, so foo@a and foo@b never share an id or a library folder.
export const idOf = (key: string, skill: string) => {
  const [name, market] = key.split("@") as [string, string];
  const n = slug(name);
  const m = slug(market);
  const sk = slug(skill);
  return n && m && sk ? { id: `plugin/${n}-${m}/${sk}`, lib: `plugin__${n}-${m}__${sk}` } : undefined;
};
const ITEM_ID = /^(plugin|local)\/[a-z0-9-]+\/[a-z0-9-]+$/;

// off: a plugin the user already switched off may be taken too (`loadout ai add`); it stays off when undone.
export async function checkMigratable(p: Paths, key: string, o: { force?: boolean; off?: boolean } = {}): Promise<{ info: PluginInfo; ids: { id: string; lib: string; skill: PluginSkill }[] }> {
  if (!PLUGIN_KEY.test(key)) throw new LoadoutError("LO-101", `not a plugin key (name@marketplace): ${key.slice(0, 80)}`);
  const info = (await listPlugins(p)).find((x) => x.key === key);
  if (!info || (!info.enabled && !o.off)) throw new LoadoutError("LO-101", `${key} is not an enabled plugin in your settings or claude.ai account`);
  if (!info.installPath || !info.skills.length) throw new LoadoutError("LO-101", `${key} has no skills to migrate`);
  if (info.enabled && info.extras.length && !o.force) throw new LoadoutError("LO-101", `${key} also provides ${info.extras.join(", ")}, which switching it off would remove (use --force to migrate anyway)`);
  const ids = info.skills.map((s) => ({ ...(idOf(key, s.name) ?? { id: "", lib: "" }), skill: s }));
  const bad = ids.filter((x) => !x.id).map((x) => x.skill.name);
  const seen = new Set<string>();
  const dup = ids.filter((x) => x.id && (seen.has(x.id) || !seen.add(x.id))).map((x) => x.skill.name);
  if (bad.length || dup.length) throw new LoadoutError("LO-101", `skill names that cannot be told apart or are unusable: ${[...bad, ...dup].join(", ")}`);
  return { info, ids };
}

// All or nothing: every skill is staged first; if any cannot be migrated nothing changes and the plugin stays on.
// `skills` limits what is copied; the plugin is switched off either way.
export async function migratePlugin(p: Paths, os: Os, key: string, o: { force?: boolean; off?: boolean; now?: Date; skills?: string[] } = {}): Promise<MigrateResult> {
  const now = o.now ?? new Date();
  const found = await checkMigratable(p, key, o);
  const info = found.info;
  const ids = o.skills ? found.ids.filter((x) => o.skills!.includes(x.skill.name)) : found.ids;
  if (!ids.length) throw new LoadoutError("LO-101", `${key}: none of the named skills exist`);
  const settingsPath = join(p.claude, "settings.json");
  const settings = await readSettingsFile(settingsPath); // before anything is copied
  const items: string[] = [];
  const made: string[] = [];
  const yamls: string[] = [];
  await mkdir(userItemsDir(p.home), { recursive: true });
  try {
    for (const { id, lib, skill: s } of ids) {
      // Only what this run creates is removed on failure: a repeat migration keeps the earlier copy (DOGFOOD #80).
      const fresh = !existsSync(join(p.home, "library", lib));
      await copySkill(s.dir, join(p.home, "library", lib));
      if (fresh) made.push(lib);
      await rm(cardDir(p.home, id), { recursive: true, force: true }); // a card of the old text must not stand in for the new
      const yaml = Bun.YAML.stringify({
        id, type: "skill", name: clean(s.name, 60) || lib, summary: s.description || `Skill ${s.name} from the ${key} plugin`,
        aliases: [slug(s.name)], tags: [slug(key.split("@")[0]!), ...slug(s.name).split("-").filter((w) => w.length > 2)].slice(0, 6), stacks: ["any"], phases: [], triggers: slug(s.name).split("-").filter((w) => w.length > 3),
        trust: "community", tier: "dormant", activation: { skill: { path: lib } },
      }, null, 2);
      const yf = join(userItemsDir(p.home), `${lib}.yaml`);
      if (!existsSync(yf)) yamls.push(yf);
      await Bun.write(yf, yaml);
      items.push(id);
    }
    // The undo record comes before the switch, so a plugin is never off without a way back.
    const rec = ((await readJsonWithBak<Record_>(stateFile(p.home)).catch(() => undefined))?.value ?? {}) as Record_;
    const earlier = rec[key];
    const sw = switchFor(info);
    // A repeat migration keeps what was there the first time, not our own "off".
    sw.before = earlier?.switch ? earlier.switch.before : (settings[sw.field] as Record<string, unknown> | undefined)?.[sw.key];
    rec[key] = { previous: info.synced ? "synced" : true, switch: sw, items, at: now.toISOString() };
    await mkdir(join(p.home, "state"), { recursive: true });
    await writeJsonAtomic(stateFile(p.home), rec);
    for (const id of items) await setTrust(p.home, id, true); // the user asked for these, so they need no separate trust step
    try {
      await setEntry(settingsPath, sw.field, sw.key, sw.field === "skillOverrides" ? "off" : false);
    } catch (e) {
      if (earlier) rec[key] = earlier;
      else delete rec[key];
      await writeJsonAtomic(stateFile(p.home), rec).catch(() => {});
      throw e;
    }
  } catch (e) {
    for (const l of made) await rm(join(p.home, "library", l), { recursive: true, force: true }).catch(() => {});
    for (const y of yamls) await rm(y, { force: true }).catch(() => {});
    throw e;
  }
  await writeRegistryFiles(p.home, await loadRegistry(registryDirFor(os, p.home), userItemsDir(p.home)));
  return { plugin: key, items };
}

export const migratedKeys = async (home: string) => Object.keys((await readJsonWithBak<Record_>(stateFile(home)).catch(() => undefined))?.value ?? {});

export async function restorePlugin(p: Paths, os: Os, key: string): Promise<{ plugin: string; removed: string[]; synced?: boolean }> {
  const rec = ((await readJsonWithBak<Record_>(stateFile(p.home)).catch(() => undefined))?.value ?? {}) as Record_;
  const r = rec[key];
  if (!r) throw new LoadoutError("LO-101", `${key} was not migrated by loadout`);
  const ids = r.items.filter((i) => ITEM_ID.test(i)); // the record is data on disk: only well-formed ids are acted on
  // Switch it back on first: a failure later leaves the original working.
  const legacy = !r.switch;
  // The record is data on disk: it may only switch back one of the two fields, in the user's settings or a project's settings.local.json.
  const sw = r.switch;
  if (sw && (!["enabledPlugins", "skillOverrides"].includes(sw.field) || (sw.file !== undefined && !(typeof sw.file === "string" && isAbsolute(sw.file) && /[\\/]\.claude[\\/]settings\.local\.json$/.test(sw.file)))))
    throw new LoadoutError("LO-101", `the undo record for ${key} is not one loadout wrote: nothing was changed`);
  if (r.switch) await setEntry(r.switch.file ?? join(p.claude, "settings.json"), r.switch.field, r.switch.key, r.switch.before);
  else if (r.previous !== "synced") await setEntry(join(p.claude, "settings.json"), "enabledPlugins", key, r.previous);
  await forgetItems({ home: p.home, claude: p.claude, sessionId: "", pid: process.pid }, ids).catch(() => {}); // links to what is about to go
  for (const id of ids) {
    const lib = libKey(id);
    await rm(join(userItemsDir(p.home), `${lib}.yaml`), { force: true });
    await rm(join(p.home, "library", lib), { recursive: true, force: true });
    await rm(cardDir(p.home, id), { recursive: true, force: true });
    await setTrust(p.home, id, false);
  }
  delete rec[key];
  await writeJsonAtomic(stateFile(p.home), rec);
  await writeRegistryFiles(p.home, await loadRegistry(registryDirFor(os, p.home), userItemsDir(p.home)));
  return { plugin: key, removed: ids, ...(legacy && r.previous === "synced" ? { synced: true } : {}) };
}

// Account-synced plugins loadout has copied that are still on (the user has not switched them off in claude.ai yet).
// A plugin whose every skill is "off" in skillOverrides (Claude Code's /skills, user or project settings) counts as off too.
export async function stillOnAfterMigrate(p: Paths, project?: string): Promise<string[]> {
  const rec = ((await readJsonWithBak<Record_>(stateFile(p.home)).catch(() => undefined))?.value ?? {}) as Record_;
  const files = [join(p.claude, "settings.json"), ...(project ? [join(project, ".claude", "settings.json"), join(project, ".claude", "settings.local.json")] : [])];
  const off: Record<string, unknown> = {};
  for (const f of files) Object.assign(off, (await readJsonWithBak<{ skillOverrides?: Record<string, unknown> }>(f).catch(() => undefined))?.value?.skillOverrides);
  const on = (await listPlugins(p)).filter((x) => x.synced && x.enabled && x.skills.some((sk) => off[`${x.key.endsWith(`@${SYNCED_SKILLS}`) ? SYNCED_SKILLS : x.key.split("@")[0]}:${sk.name}`] !== "off")).map((x) => x.key);
  return Object.entries(rec).filter(([k, r]) => r.previous === "synced" && on.includes(k)).map(([k]) => k);
}
