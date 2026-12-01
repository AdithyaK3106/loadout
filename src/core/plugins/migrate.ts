import { existsSync } from "node:fs";
import { cp, lstat, mkdir, readdir, readFile, realpath, rename, rm } from "node:fs/promises";
import { basename, join, relative, isAbsolute } from "node:path";
import { LoadoutError } from "../../platform/errors";
import { readJsonWithBak, writeJsonAtomic } from "../../platform/fsx";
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
// synced: the plugin comes from the user's claude.ai account (<claude>/plugins/synced); only the user can switch it off, in claude.ai.
export interface PluginInfo { key: string; enabled: boolean; installPath?: string; skills: PluginSkill[]; extras: string[]; synced?: boolean }
interface Paths { home: string; claude: string }
const stateFile = (home: string) => join(home, "state", "plugins-migrated.json");
type Record_ = Record<string, { previous: boolean | "synced"; items: string[]; at: string }>;

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
const clean = (s: string, n: number) => s.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, n);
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

export async function listPlugins({ claude }: Paths, project?: string): Promise<PluginInfo[]> {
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
      if (installPath && inside(root, installPath)) await scan(installPath, skills, extras);
      else installPath = undefined;
    } catch {}
    out.push({ key, enabled: enabled === true, installPath, skills, extras });
  }
  return [...out, ...(await listSynced(claude, enabledPlugins)), ...(await listSyncedSkills(claude))];
}

// DOGFOOD #49: standalone skills synced from claude.ai (<claude>/skills/synced/<account>/<skill>, shown as `anthropic-skills:<skill>`).
// Each one is its own one-skill entry, so the user migrates only the ones they want; only claude.ai or /skills can switch one off.
export const SYNCED_SKILLS = "anthropic-skills";
async function listSyncedSkills(claude: string): Promise<PluginInfo[]> {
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
      out.push({ key, enabled: true, installPath: dir, skills: [{ name: String(sk.name), dir, description: await skillDescription(join(dir, "SKILL.md")) }], extras: [], synced: true });
    }
  }
  return out;
}

async function scan(installPath: string, skills: PluginSkill[], extras: string[]): Promise<void> {
  for (const e of await readdir(join(installPath, "skills"), { withFileTypes: true }).catch(() => [])) {
    const dir = join(installPath, "skills", e.name);
    if (e.isDirectory() && (await lstat(join(dir, "SKILL.md")).then((s) => s.isFile(), () => false))) skills.push({ name: e.name, dir, description: await skillDescription(join(dir, "SKILL.md")) });
  }
  for (const x of ["commands", "agents", "hooks", ".mcp.json"]) if (await lstat(join(installPath, x)).then(() => true, () => false)) extras.push(x.replace(/^\./, ""));
}

// Plugins synced from the user's claude.ai account: <claude>/plugins/synced/<account>/manifest.json lists them (name, marketplaceName).
// `/plugin` switches one off locally as enabledPlugins["<name>@synced"] = false, leaving the account manifest unchanged (DOGFOOD #56).
async function listSynced(claude: string, enabledPlugins: Record<string, unknown>): Promise<PluginInfo[]> {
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
      await scan(dir, info.skills, info.extras);
      out.push(info);
    }
  }
  return out;
}

// Checks a skill folder (no links, within the caps), then copies it next to its destination and renames it into place,
// so a failure never leaves a half-copied library folder or deletes a good one first.
async function copySkill(src: string, dst: string): Promise<void> {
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
    await rm(dst, { recursive: true, force: true });
    await rename(tmp, dst);
  } catch (e) {
    await rm(tmp, { recursive: true, force: true }).catch(() => {});
    throw e;
  }
}

// turnOff: "claude.ai" when only the user can switch the plugin off (an account-synced plugin).
export interface MigrateResult { plugin: string; items: string[]; turnOff?: "claude.ai" }

// Ids carry the marketplace, so foo@a and foo@b never share an id or a library folder.
const idOf = (key: string, skill: string) => {
  const [name, market] = key.split("@") as [string, string];
  const n = slug(name);
  const m = slug(market);
  const sk = slug(skill);
  return n && m && sk ? { id: `plugin/${n}-${m}/${sk}`, lib: `plugin__${n}-${m}__${sk}` } : undefined;
};
const ITEM_ID = /^plugin\/[a-z0-9-]+\/[a-z0-9-]+$/;

export async function checkMigratable(p: Paths, key: string, o: { force?: boolean } = {}): Promise<{ info: PluginInfo; ids: { id: string; lib: string; skill: PluginSkill }[] }> {
  if (!PLUGIN_KEY.test(key)) throw new LoadoutError("LO-101", `not a plugin key (name@marketplace): ${key.slice(0, 80)}`);
  const info = (await listPlugins(p)).find((x) => x.key === key);
  if (!info || !info.enabled) throw new LoadoutError("LO-101", `${key} is not an enabled plugin in your settings or claude.ai account`);
  if (!info.installPath || !info.skills.length) throw new LoadoutError("LO-101", `${key} has no skills to migrate`);
  if (info.extras.length && !o.force) throw new LoadoutError("LO-101", `${key} also provides ${info.extras.join(", ")}, which switching it off would remove (use --force to migrate anyway)`);
  const ids = info.skills.map((s) => ({ ...(idOf(key, s.name) ?? { id: "", lib: "" }), skill: s }));
  const bad = ids.filter((x) => !x.id).map((x) => x.skill.name);
  const seen = new Set<string>();
  const dup = ids.filter((x) => x.id && (seen.has(x.id) || !seen.add(x.id))).map((x) => x.skill.name);
  if (bad.length || dup.length) throw new LoadoutError("LO-101", `skill names that cannot be told apart or are unusable: ${[...bad, ...dup].join(", ")}`);
  return { info, ids };
}

// All or nothing: every skill is staged first; if any cannot be migrated nothing changes and the plugin stays on.
export async function migratePlugin(p: Paths, os: Os, key: string, o: { force?: boolean; now?: Date } = {}): Promise<MigrateResult> {
  const now = o.now ?? new Date();
  const { info, ids } = await checkMigratable(p, key, o);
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
    rec[key] = { previous: info.synced ? "synced" : true, items, at: now.toISOString() };
    await mkdir(join(p.home, "state"), { recursive: true });
    await writeJsonAtomic(stateFile(p.home), rec);
    for (const id of items) await setTrust(p.home, id, true); // the user asked for these, so they need no separate `loadout trust`
    if (info.synced) {
      await writeRegistryFiles(p.home, await loadRegistry(registryDirFor(os, p.home), userItemsDir(p.home)));
      return { plugin: key, items, turnOff: "claude.ai" }; // loadout never changes the user's account
    }
    const sf = join(p.claude, "settings.json");
    const settings = ((await readJsonWithBak<Record<string, unknown>>(sf))?.value ?? {}) as { enabledPlugins?: Record<string, unknown> };
    settings.enabledPlugins = { ...settings.enabledPlugins, [key]: false };
    try {
      await writeJsonAtomic(sf, settings);
    } catch (e) {
      delete rec[key];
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
  if (r.previous !== "synced") {
    const sf = join(p.claude, "settings.json");
    const settings = ((await readJsonWithBak<Record<string, unknown>>(sf))?.value ?? {}) as { enabledPlugins?: Record<string, unknown> };
    settings.enabledPlugins = { ...settings.enabledPlugins, [key]: r.previous };
    await writeJsonAtomic(sf, settings); // switch it back on first: a failure later leaves the plugin working
  }
  await forgetItems({ home: p.home, claude: p.claude, sessionId: "", pid: process.pid }, ids).catch(() => {}); // links to what is about to go
  for (const id of ids) {
    const lib = id.replace(/^plugin\//, "plugin__").replace("/", "__");
    await rm(join(userItemsDir(p.home), `${lib}.yaml`), { force: true });
    await rm(join(p.home, "library", lib), { recursive: true, force: true });
    await rm(cardDir(p.home, id), { recursive: true, force: true });
    await setTrust(p.home, id, false);
  }
  delete rec[key];
  await writeJsonAtomic(stateFile(p.home), rec);
  await writeRegistryFiles(p.home, await loadRegistry(registryDirFor(os, p.home), userItemsDir(p.home)));
  return { plugin: key, removed: ids, ...(r.previous === "synced" ? { synced: true } : {}) };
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
