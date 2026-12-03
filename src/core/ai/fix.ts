import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, cp, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { readJsonWithBak, writeJsonAtomic } from "../../platform/fsx";
import { type Os, resolvePaths } from "../../platform/paths";
import { installAgy } from "../agy/install";
import { newId } from "../add/history";
import { readControls, selected } from "../controls";
import { commandSkills } from "../install/commands";
import { type Check, doctor } from "../install/doctor";
import { type Repair, repairs } from "../install/fix";
import { claudeRunner, install, manifestFile, readManifest, type Run, settingsFile } from "../install/install";
import { syncItem } from "../library/fetch";
import { registryDirFor } from "../registry/dirs";
import { loadRegistry, userItemsDir } from "../registry/load";
import { hashSource, itemSource, writeRegistryFiles } from "../registry/lock";
import { agySettingsFile, pluginDir } from "../agy/paths";
import { PHASE_AGENT_KINDS, phaseAgentName } from "../runs/policies";
import { AiError, needsInput } from "./envelope";
import { createToken, takeToken } from "./tokens";
import { recordRun } from "./write";

const SAYS: Record<Repair, string> = {
  install: "reinstall loadout's hooks, agents, slash commands and MCP registration",
  "install antigravity": "reinstall loadout's plugin for Antigravity",
  "library sync": "download the add-on content that is missing or differs from its pin",
  "registry build": "rebuild loadout's list of add-ons",
  chmod: "make loadout's data folder writable by you only",
};
const idOf = (r: Repair) => r.replace(/ /g, "-");

export interface Step { id: string; check: string; says: string; undoable: true; repair: Repair; detail: string }

export async function planFix(os: Os, run?: Run): Promise<{ steps: Step[]; manual: Check[] }> {
  const checks = (await doctor({ os, ...(run ? { run } : {}) })).filter((c) => c.status !== "ok");
  const { todo, manual } = repairs(checks);
  const steps = todo.map((r): Step => {
    const mine = checks.filter((c) => repairs([c]).todo.includes(r));
    return { id: idOf(r), check: mine.map((c) => c.name).join(", "), says: SAYS[r], undoable: true, repair: r, detail: mine.map((c) => c.detail).join("; ") };
  });
  return { steps, manual };
}

export const publicStep = ({ id, check, says, undoable }: Step) => ({ id, check, says, undoable });
const tied = (steps: Step[]) => steps.map((s) => [s.id, s.check, s.detail]);

// --- snoozes: a "no" silences the start line for that step for 7 days (§11).
const SNOOZE_MS = 7 * 86_400_000;
const snoozeFile = (home: string) => join(home, "state", "snooze.json");
const readSnooze = async (home: string) => ((await readJsonWithBak<Record<string, number>>(snoozeFile(home)).catch(() => undefined))?.value ?? {}) as Record<string, number>;
export const snoozed = async (home: string, now = Date.now()) => new Set(Object.entries(await readSnooze(home)).filter(([, until]) => until > now).map(([id]) => id));

export async function snooze(os: Os, id: string, run?: Run) {
  const { home } = resolvePaths(os);
  const { steps } = await planFix(os, run);
  if (!steps.some((s) => s.id === id)) throw new AiError("unknown_id", `no repair step ${id} is waiting`, "see the steps with: loadout ai fix");
  if ((await snoozed(home)).has(id)) return { changed: false, snoozed: id };
  await mkdir(join(home, "state"), { recursive: true });
  await writeJsonAtomic(snoozeFile(home), { ...(await readSnooze(home)), [id]: Date.now() + SNOOZE_MS });
  return { changed: true, snoozed: id };
}

// --- undo data: what every file a repair may write looked like before and after.
export interface FixUndo { dir: string; files: { path: string; had: string | null; after: string | null }[]; library: string[]; replaced: { name: string; had: string }[]; mcpAdded: boolean; mcpWas?: { command: string; args: string[] }; mode?: number; plugin?: string }

const sha = (b: Uint8Array | null) => (b === null ? null : createHash("sha256").update(b).digest("hex"));
// Only "not there" is null: a file that cannot be read must stop the repair, or undo would delete it.
const read = (f: string) => readFile(f).catch((e: NodeJS.ErrnoException) => { if (e.code === "ENOENT") return null; throw e; });

function touched(os: Os): string[] {
  const { home, claude } = resolvePaths(os);
  return [
    settingsFile(claude),
    manifestFile(home),
    join(home, "config.json"),
    join(home, "registry", "index.json"),
    join(home, "registry", "registry.lock.json"),
    join(home, "library", "library.json"),
    agySettingsFile(os),
    ...["loadout-scout", ...PHASE_AGENT_KINDS.map(phaseAgentName)].map((n) => join(claude, "agents", `${n}.md`)),
    // The last three are what 0.2.0 installed and a reinstall may remove.
    ...[...commandSkills("loadout").map((k) => k.name), "loadout-setup", "load", "loadout-doctor", "loadout-pin"].map((n) => join(claude, "skills", n, "SKILL.md")),
  ];
}
const libraryEntries = (home: string) => readdir(join(home, "library")).catch(() => [] as string[]);

async function runStep(os: Os, r: Repair, run?: Run): Promise<void> {
  const { home } = resolvePaths(os);
  if (r === "install") return void (await install({ os, log: () => {}, ...(run ? { run } : {}) }));
  if (r === "install antigravity") return void (await installAgy({ os }));
  if (r === "chmod") return chmod(home, 0o700);
  const reg = await loadRegistry(registryDirFor(os, home), userItemsDir(home));
  if (r === "library sync") {
    const controls = await readControls(home);
    for (const item of reg.items.values()) if (item.source && selected(controls, item)) await syncItem(home, item, { base: os.env.LOADOUT_TARBALL_BASE });
  }
  await writeRegistryFiles(home, reg);
}

export async function applyFix(os: Os, o: { token?: string; only?: string[]; run?: Run }) {
  const { home } = resolvePaths(os);
  if (!o.token) throw needsInput("--plan-token", "call loadout ai fix without --yes, show the user the steps, then pass its plan_token");
  const { steps } = await planFix(os, o.run);
  const unknown = (o.only ?? []).filter((id) => !steps.some((s) => s.id === id));
  const t = await takeToken(home, "fix", o.token, tied(steps));
  if (t === "changed" || t === "expired") throw new AiError("plan_stale", t === "changed" ? "what is broken has changed since the plan" : "the plan token expired", "call loadout ai fix again and ask the user again");
  if (t !== "ok") throw new AiError("bad_token", "unknown or already used plan token", "call loadout ai fix for a new one");
  if (unknown.length) throw new AiError("unknown_id", `no repair step ${unknown.join(", ")} in the plan`, "see the steps with: loadout ai fix");
  const chosen = steps.filter((s) => !o.only || o.only.includes(s.id));
  if (!chosen.length) return { changed: false, applied: [] as string[], failed: [] as string[] };

  const dir = join(home, "backups", `fix-${newId()}`);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const paths = touched(os);
  const before = await Promise.all(paths.map(read));
  const lib = new Set(await libraryEntries(home));
  const registered = async () => (await (o.run ?? claudeRunner(os))(["mcp", "get", "loadout"]).catch(() => undefined))?.code === 0;
  const hadMcp = await registered();
  const mcpWas = (await readManifest(home))?.changes.find((c) => c.kind === "mcp") as { command: string; args: string[] } | undefined;
  const plugin = pluginDir(os);
  const hadPlugin = existsSync(plugin);
  // Library copies a sync may replace (loadout's own older pins) are kept to put back.
  const replaced: FixUndo["replaced"] = [];
  if (chosen.some((s) => s.repair === "library sync")) {
    for (const item of (await loadRegistry(registryDirFor(os, home), userItemsDir(home))).items.values()) {
      const src = item.source && itemSource(home, item);
      if (!src || !existsSync(src) || (await hashSource(src)) === item.source!.sha256) continue;
      const had = join(dir, `lib-${replaced.length}`);
      await cp(src, had, { recursive: true });
      replaced.push({ name: basename(src), had });
    }
  }
  const mode = chosen.some((s) => s.repair === "chmod") ? (await stat(home)).mode & 0o777 : undefined;

  const applied: string[] = [];
  const failed: string[] = [];
  for (const s of chosen) {
    try {
      await runStep(os, s.repair, o.run);
      applied.push(s.id);
    } catch (e) {
      failed.push(`${s.id}: ${(e instanceof Error ? e.message : String(e)).split("\n")[0]}`);
    }
  }

  const files: FixUndo["files"] = [];
  for (const [i, path] of paths.entries()) {
    const was = before[i]!;
    const after = sha(await read(path));
    if (sha(was) === after) continue;
    const had = was === null ? null : join(dir, String(i));
    if (had) await writeFile(had, was!, { mode: 0o600 });
    files.push({ path, had, after });
  }
  const fix: FixUndo = { dir, files, library: (await libraryEntries(home)).filter((n) => !lib.has(n) && n !== "library.json"), replaced, mcpAdded: !hadMcp && (await registered()), ...(hadMcp && mcpWas && chosen.some((s) => s.repair === "install") ? { mcpWas: { command: mcpWas.command, args: mcpWas.args } } : {}), ...(mode !== undefined ? { mode } : {}) };
  if (!hadPlugin && existsSync(plugin)) fix.plugin = plugin;
  // A step that failed halfway may have written already: whatever changed can be undone.
  const wrote = applied.length > 0 || files.length > 0 || fix.mcpAdded || hadMcp !== (await registered());
  const history_id = wrote ? await recordRun(home, { fix }) : undefined;
  if (failed.length) throw new AiError("failed", failed.join("; ").slice(0, 500), wrote ? "part was applied: loadout ai undo reverses it" : "nothing was applied");
  return { changed: true, applied, failed, history_id, still_broken: (await planFix(os, o.run)).steps.map(publicStep), notes: ["Restart Claude Code sessions to pick it up."] };
}

// A file the user changed since the repair is left alone and named.
export async function undoFix(os: Os, fix: FixUndo, run?: Run): Promise<{ errors: string[]; notes: string[] }> {
  const { home } = resolvePaths(os);
  const notes: string[] = [];
  for (const f of fix.files) {
    if (sha(await read(f.path)) !== f.after) notes.push(`kept ${f.path}: changed since the repair`);
    else if (f.had === null) await rm(f.path, { force: true });
    else if (existsSync(f.had)) {
      await mkdir(dirname(f.path), { recursive: true });
      await writeFile(f.path, await readFile(f.had));
    }
  }
  for (const n of fix.library) await rm(join(home, "library", n), { recursive: true, force: true });
  for (const r of fix.replaced) {
    await rm(join(home, "library", r.name), { recursive: true, force: true });
    await cp(r.had, join(home, "library", r.name), { recursive: true });
  }
  if (fix.plugin) await rm(fix.plugin, { recursive: true, force: true });
  const claude = run ?? claudeRunner(os);
  if (fix.mcpAdded) await claude(["mcp", "remove", "--scope", "user", "loadout"]).catch(() => undefined);
  if (fix.mcpWas) {
    const env: Record<string, string> = {};
    for (const k of ["LOADOUT_HOME", "CLAUDE_CONFIG_DIR"]) if (os.env[k]) env[k] = os.env[k]!;
    await claude(["mcp", "remove", "--scope", "user", "loadout"]).catch(() => undefined);
    const r = await claude(["mcp", "add-json", "--scope", "user", "loadout", JSON.stringify({ type: "stdio", ...fix.mcpWas, env })]).catch(() => undefined);
    if (r?.code !== 0) return { errors: ["could not register loadout's MCP server again: run loadout install"], notes };
  }
  if (fix.mode !== undefined && os.platform !== "win32") await chmod(home, fix.mode);
  return { errors: [], notes };
}

export async function fixPlan(os: Os, run?: Run) {
  const { home } = resolvePaths(os);
  const { steps } = await planFix(os, run);
  return { changed: false, plan: { steps: steps.map(publicStep) }, ...(steps.length ? { plan_token: await createToken(home, "fix", tied(steps)) } : {}) };
}
