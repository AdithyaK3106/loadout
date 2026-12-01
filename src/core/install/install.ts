import { PHASE_AGENT_KINDS, phaseAgentName } from "../runs/policies";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, cp, mkdir, readdir, readFile, rm, rmdir, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { LoadoutError } from "../../platform/errors";
import { readJsonWithBak, writeFileAtomic, writeJsonAtomic } from "../../platform/fsx";
import { type Os, realOs, resolvePaths } from "../../platform/paths";
import { runToEnd } from "../../platform/spawn";
import { gcLinks } from "../activators/skills";
import { pidAlive } from "../../platform/proc";
import { migratedKeys, restorePlugin } from "../plugins/migrate";
import { newHookToken, rotateHookToken } from "../config";
import { loadRegistry, userItemsDir } from "../registry/load";
import { writeRegistryFiles } from "../registry/lock";
import { commandSkills } from "./commands";
import { EMBEDDED } from "./embedded.generated";
import { ALLOW_TOOLS, checkShape, commandLine, mergeHooks, removeHooks } from "./hooks";
import { registryDirFor } from "../registry/dirs";

export const MIN_CLAUDE = "2.1.323";
const REPO = join(import.meta.dir, "..", "..", "..");

type Rec = Record<string, unknown>;
export type Change =
  | { kind: "settings-hooks" }
  | { kind: "permissions"; entries: string[] }
  | { kind: "mcp"; name: string; command: string; args: string[] }
  | { kind: "file"; path: string; sha256: string }
  | { kind: "statusline"; command: string; previous?: unknown };
export interface Manifest { schema_version: 1; installed_at: string; claude_version: string; home: string; claude_dir: string; backups: string[]; changes: Change[] }
export type Run = (args: string[]) => Promise<{ code: number | null; stdout: string; stderr: string }>;

export interface InstallOpts { os?: Os; dryRun?: boolean; allowTools?: boolean; statusline?: boolean; run?: Run; gateway?: { command: string; args: string[] }; log?: (line: string) => void }

export const sha = (b: string | Uint8Array) => createHash("sha256").update(b).digest("hex");
export const manifestFile = (home: string) => join(home, "state", "install-manifest.json");
export const settingsFile = (claude: string) => join(claude, "settings.json");
// A compiled binary's own files live in a virtual folder (/$bunfs on Linux and macOS, ~BUN on Windows).
const COMPILED = /\$bunfs|~BUN/.test(import.meta.dir);

// Where the registry and scout file come from: LOADOUT_ASSETS, else the repo (a dev run only), else the copy embedded in the binary.
export function assetSource(os: Os, repo: string = REPO, compiled: boolean = COMPILED): string {
  if (os.env.LOADOUT_ASSETS) return os.env.LOADOUT_ASSETS;
  return !compiled && existsSync(join(repo, "registry", "items")) ? repo : "<embedded>";
}

// The embedded copy is written under <home>/assets/<hash>/ (atomic writes; other hashes are removed, so upgrades leave nothing behind).
export async function ensureAssets(os: Os, home: string, repo: string = REPO, compiled: boolean = COMPILED): Promise<string> {
  const src = assetSource(os, repo, compiled);
  if (src !== "<embedded>") return src;
  const hash = sha(JSON.stringify(EMBEDDED)).slice(0, 12);
  const root = join(home, "assets");
  const dir = join(root, hash);
  for (const [rel, text] of Object.entries(EMBEDDED)) {
    const f = join(dir, ...rel.split("/"));
    await mkdir(dirname(f), { recursive: true });
    await writeFileAtomic(f, text);
  }
  for (const d of await readdir(root).catch(() => [] as string[])) if (d !== hash) await rm(join(root, d), { recursive: true, force: true }).catch(() => {});
  return dir;
}

// The spawn helper passes only a small safe environment, so the folder Claude Code reads its config from is added back:
// without it `claude mcp add-json` registers the server in ~/.claude.json while hooks and agents go to CLAUDE_CONFIG_DIR (found by e2e slice 17).
export const claudeRunner = (os: Os): Run => (args) =>
  runToEnd(os.env.LOADOUT_CLAUDE_BIN || "claude", args, { os, env: os.env.CLAUDE_CONFIG_DIR ? { CLAUDE_CONFIG_DIR: os.env.CLAUDE_CONFIG_DIR } : {} });

// A compiled binary runs itself; a dev run goes through bun and the repo's main.ts.
export function gatewayCommand(): { command: string; args: string[] } {
  const exe = process.execPath;
  return /(^|[\\/])bun(\.exe)?$/i.test(exe) ? { command: exe, args: ["run", join(REPO, "src", "cli", "main.ts"), "gateway"] } : { command: exe, args: ["gateway"] };
}

export const semverGte = (a: string, b: string) => {
  const p = (v: string) => v.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const [x, y] = [p(a), p(b)];
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
  return true;
};

export async function claudeVersion(run: Run): Promise<string> {
  const r = await run(["--version"]).catch(() => undefined);
  const v = r && r.code === 0 ? /(\d+\.\d+\.\d+)/.exec(r.stdout)?.[1] : undefined;
  if (!v) throw new LoadoutError("LO-503", "the claude command was not found or did not report a version", {});
  return v;
}

export async function readSettings(claude: string): Promise<Rec> {
  const f = settingsFile(claude);
  if (!existsSync(f)) return {};
  try {
    const v = JSON.parse(await readFile(f, "utf8"));
    if (v && typeof v === "object" && !Array.isArray(v)) {
      checkShape(v as Rec);
      return v as Rec;
    }
  } catch (e) {
    if (e instanceof Error && e.message.startsWith("settings.json:")) throw e;
  }
  throw new Error(`${f} is not valid JSON. Fix it or move it aside; loadout will not touch it.`);
}

export async function readManifest(home: string): Promise<Manifest | undefined> {
  return (await readJsonWithBak<Manifest>(manifestFile(home)).catch(() => undefined))?.value;
}

// Returns the lines it did (or, with dryRun, would do). Every change is written to the manifest as it happens, so a failure halfway can still be uninstalled.
export async function install(o: InstallOpts = {}): Promise<string[]> {
  const os = o.os ?? realOs();
  const { home, claude } = resolvePaths(os);
  const run = o.run ?? claudeRunner(os);
  const lines: string[] = [];
  const say = (l: string) => (lines.push(l), o.log?.(l));
  const dry = !!o.dryRun;
  const prefix = dry ? "would " : "";

  const version = await claudeVersion(run);
  if (!semverGte(version, MIN_CLAUDE)) throw new LoadoutError("LO-503", `Claude Code ${version} is older than the supported ${MIN_CLAUDE}`, { version });
  const settings = await readSettings(claude); // refuses invalid JSON before anything is changed
  const prev = await readManifest(home);
  const manifest: Manifest = { schema_version: 1, installed_at: new Date().toISOString(), claude_version: version, home, claude_dir: claude, backups: prev?.backups ?? [], changes: prev?.changes ?? [] };
  const save = () => mkdir(dirname(manifestFile(home)), { recursive: true }).then(() => writeJsonAtomic(manifestFile(home), manifest));
  const note = (c: Change) => {
    manifest.changes = manifest.changes.filter((x) => !(x.kind === c.kind && (c.kind === "file" ? (x as { path: string }).path === c.path : c.kind === "mcp" ? (x as { name: string }).name === c.name : true)));
    manifest.changes.push(c);
  };

  say(`${prefix}use Claude Code ${version}, config ${claude}, data ${home}`);

  // FR-S6: the data folder holds the hook token and the library, so only its owner may write there.
  if (!dry) {
    await mkdir(home, { recursive: true, mode: 0o700 });
    if (os.platform !== "win32") await chmod(home, 0o700);
  }

  // 1. backup
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  if (existsSync(settingsFile(claude))) {
    const b = join(home, "backups", ts, "settings.json");
    say(`${prefix}back up settings.json to ${b}`);
    if (!dry) {
      await mkdir(dirname(b), { recursive: true });
      await cp(settingsFile(claude), b);
      manifest.backups.push(b);
    }
  }

  // 2. registry and scout agent files
  const src = dry ? assetSource(os) : await ensureAssets(os, home);
  const g0 = o.gateway ?? gatewayCommand();
  const cmdLine = commandLine([g0.command, ...g0.args.filter((a) => a !== "gateway")], os.platform);
  say(`${prefix}write the slash commands /load, /loadout-status, /loadout-why, /loadout-doctor, /loadout-off, /loadout-on, /loadout-pin`);
  say(`${prefix}copy the registry from ${join(src, "registry")} to ${join(home, "registry")}`);
  const agentNames = ["loadout-scout", ...PHASE_AGENT_KINDS.map(phaseAgentName)];
  say(`${prefix}write ${agentNames.length} agent files in ${join(claude, "agents")}`);
  if (!dry) {
    // items/ is replaced, not merged, so an item dropped upstream stops being routable.
    await rm(join(home, "registry", "items"), { recursive: true, force: true });
    await rm(join(home, "registry", "cards"), { recursive: true, force: true });
    for (const f of ["items", "lexicon.yaml", "cards"]) if (f !== "cards" || existsSync(join(src, "registry", f))) await cp(join(src, "registry", f), join(home, "registry", f), { recursive: true });
    await mkdir(join(claude, "agents"), { recursive: true });
    await mkdir(join(claude, "skills"), { recursive: true });
    for (const n of agentNames) {
      const dst = join(claude, "agents", `${n}.md`);
      const text = await readFile(join(src, "assets", "agents", `${n}.md`));
      await writeFile(dst, text);
      note({ kind: "file", path: dst, sha256: sha(text) });
    }
    for (const k of commandSkills(cmdLine)) {
      const f = join(claude, "skills", k.name, "SKILL.md");
      // A skill of the user's own with this name (e.g. "load") is never overwritten; every loadout command text names loadout.
      const mine = await readFile(f, "utf8").then((t) => t.includes("loadout"), () => true);
      if (!mine) { say(`kept ${f}: a skill of yours has that name, so /${k.name} is not installed`); continue; }
      await mkdir(dirname(f), { recursive: true });
      await writeFile(f, k.text);
      note({ kind: "file", path: f, sha256: sha(k.text) });
    }
    await save();
    const reg = await loadRegistry(registryDirFor(os, home), userItemsDir(home)); // the same directory the gateway and doctor read
    if (reg.warnings.length) throw new Error(`registry has problems: ${reg.warnings.join("; ")}`);
    const lock = await writeRegistryFiles(home, reg);
    say(`built the registry: ${Object.keys(lock.items).length} locked of ${reg.items.size} items (library content comes from \`loadout library sync\`)`);
  }

  // 3. MCP registration (remove first: a reinstall must not fail on "already exists")
  const g = o.gateway ?? gatewayCommand();
  const env: Record<string, string> = {};
  for (const k of ["LOADOUT_HOME", "CLAUDE_CONFIG_DIR"]) if (os.env[k]) env[k] = os.env[k]!;
  say(`${prefix}register the MCP server "loadout" (user scope): ${[g.command, ...g.args].join(" ")}`);
  if (!dry) {
    await run(["mcp", "remove", "--scope", "user", "loadout"]).catch(() => undefined);
    const add = await run(["mcp", "add-json", "--scope", "user", "loadout", JSON.stringify({ type: "stdio", command: g.command, args: g.args, env })]);
    if (add.code !== 0) throw new Error(`claude mcp add-json failed (exit ${add.code}): ${add.stderr.trim()}`);
    note({ kind: "mcp", name: "loadout", command: g.command, args: g.args });
    await save();
  }

  // 4. hooks (and permissions with consent); the token is new on every install
  if (o.statusline) say(`${prefix}set the status line to loadout statusline (wrapping your current one, if any)`);
  say(`${prefix}merge the loadout hooks into ${settingsFile(claude)} with a new token`);
  if (o.allowTools) say(`${prefix}allow ${ALLOW_TOOLS.length} loadout tools (never loadout_call)`);
  if (!dry) {
    const token = newHookToken();
    let next = mergeHooks(settings, token, cmdLine);
    if (o.allowTools) {
      const perms = { ...((next.permissions as Rec | undefined) ?? {}) };
      const allow = Array.isArray(perms.allow) ? (perms.allow as string[]) : [];
      const added = ALLOW_TOOLS.filter((t) => !allow.includes(t));
      next = { ...next, permissions: { ...perms, allow: [...allow, ...added] } };
      const old = manifest.changes.find((c) => c.kind === "permissions") as { entries: string[] } | undefined;
      note({ kind: "permissions", entries: [...new Set([...(old?.entries ?? []), ...added])] });
    }
    if (o.statusline) {
      const prior = manifest.changes.find((c) => c.kind === "statusline") as { command: string; previous?: unknown } | undefined;
      const current = (next as Rec).statusLine as { type?: string; command?: string } | undefined;
      // Our own earlier line is never "previous": on a reinstall we keep what was saved the first time, unless the user has put a different one there since.
      const previous = prior && current?.command === prior.command ? prior.previous : current;
      const ours = `${cmdLine} statusline`;
      const wrapped = previous && (previous as { type?: string }).type === "command" && typeof (previous as { command?: unknown }).command === "string" ? `${ours} --wrap ${commandLine([(previous as { command: string }).command], os.platform)}` : ours;
      if (previous && (previous as { type?: string }).type !== "command") say("your existing status line is not a command; it is replaced and restored on uninstall");
      next = { ...next, statusLine: { type: "command", command: wrapped, padding: 0 } };
      note({ kind: "statusline", command: wrapped, ...(previous !== undefined ? { previous } : {}) });
    }
    await mkdir(claude, { recursive: true });
    // Settings first, token second; if the token cannot be saved the old settings go back, so hooks and gateway never disagree.
    await writeJsonAtomic(settingsFile(claude), next);
    try {
      await rotateHookToken(home, token);
    } catch (e) {
      await writeJsonAtomic(settingsFile(claude), settings);
      throw e;
    }
    note({ kind: "settings-hooks" });
    await save();
    say("done. Restart Claude Code sessions so they pick up the new hooks. Next: loadout library sync, then loadout registry build");
  }
  return lines;
}

// Reverses exactly what the manifest lists. Files the user edited since are kept. Data goes only with removeData.
export async function uninstall(o: { os?: Os; removeData?: boolean; run?: Run; log?: (l: string) => void } = {}): Promise<string[]> {
  const os = o.os ?? realOs();
  const { home, claude } = resolvePaths(os);
  const run = o.run ?? claudeRunner(os);
  const lines: string[] = [];
  const say = (l: string) => (lines.push(l), o.log?.(l));
  const m = await readManifest(home);
  if (!m) {
    say("nothing to uninstall: no install manifest found");
    return lines;
  }
  if (o.removeData && (m.home !== home || basename(home) === "" || home === dirname(home))) throw new Error(`refusing to remove ${home}: it is not the data folder the install manifest recorded (nothing was changed)`);
  // Migrated plugins go back on first: their undo record and loadout's copies live in the data folder (DOGFOOD #80).
  let removeData = o.removeData;
  for (const key of await migratedKeys(home)) {
    try {
      const r = await restorePlugin({ home, claude }, os, key);
      say(r.synced ? `removed loadout's copies of ${key}: switch it back on in your claude.ai plugin settings` : `switched the migrated plugin ${key} back on`);
    } catch (e) {
      removeData = false;
      say(`could not restore ${key} (${e instanceof Error ? e.message : e}): the data folder is kept; run: loadout plugins restore ${key}`);
    }
  }
  await gcLinks({ home, claude, sessionId: "", pid: process.pid }, pidAlive).catch(() => {}); // links of killed sessions
  const perms = (m.changes.find((c) => c.kind === "permissions") as { entries: string[] } | undefined)?.entries ?? [];
  if (m.changes.some((c) => c.kind === "settings-hooks") || perms.length) {
    let s = await readSettings(claude).catch(() => undefined);
    if (!s) say("settings.json is not valid JSON; hooks left in place");
    else {
      s = removeHooks(s);
      if (perms.length && s.permissions && typeof s.permissions === "object") {
        const p = s.permissions as { allow?: string[] };
        if (Array.isArray(p.allow)) p.allow = p.allow.filter((a) => !perms.includes(a));
      }
      await writeJsonAtomic(settingsFile(claude), s);
      say("removed the loadout hooks and permissions from settings.json");
    }
  }
  const sl = m.changes.find((c) => c.kind === "statusline") as { command: string; previous?: unknown } | undefined;
  if (sl) {
    const s = await readSettings(claude).catch(() => undefined);
    const cur = (s?.statusLine as { command?: string } | undefined)?.command;
    if (!s) say("settings.json is not valid JSON; status line left in place");
    else if (cur !== sl.command) say("kept the status line: it was changed after install");
    else {
      const { statusLine: _drop, ...rest } = s;
      await writeJsonAtomic(settingsFile(claude), sl.previous === undefined ? rest : { ...rest, statusLine: sl.previous });
      say("restored your previous status line");
    }
  }
  if (m.changes.some((c) => c.kind === "mcp")) {
    const r = await run(["mcp", "remove", "--scope", "user", "loadout"]).catch(() => undefined);
    say(r && r.code === 0 ? "removed the MCP server registration" : "could not remove the MCP server (remove it with: claude mcp remove loadout)");
  }
  for (const c of m.changes) {
    if (c.kind !== "file") continue;
    const cur = await readFile(c.path).catch(() => undefined);
    if (!cur) continue;
    if (sha(cur) !== c.sha256) say(`kept ${c.path}: it was edited after install`);
    else {
      await rm(c.path, { force: true });
      const folder = basename(dirname(c.path));
      if (folder.startsWith("loadout-") || folder === "load") await rmdir(dirname(c.path)).catch(() => {}); // our own skill folder, if now empty (rmdir never removes a non-empty one)
      say(`removed ${c.path}`);
    }
  }
  if (removeData) {
    await gcLinks({ home, claude, sessionId: "", pid: process.pid }, () => false).catch(() => {});
    await rm(home, { recursive: true, force: true });
    say(`removed ${home}`);
  } else {
    await rm(manifestFile(home), { force: true });
    await rm(`${manifestFile(home)}.bak`, { force: true }); // readJsonWithBak would otherwise bring it back
    say(`kept ${home} (library, state); removed only the install manifest`);
  }
  return lines;
}
