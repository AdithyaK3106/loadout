import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { readJsonWithBak, writeFileAtomic, writeJsonAtomic } from "../../../src/platform/fsx";
import { pathFor, realOs, type Os } from "../../../src/platform/paths";
import { runToEnd } from "../../../src/platform/spawn";

export interface Sandbox { root: string; home: string; cfg: string; project: string; fixtures: string }

// Claude Code loads memory from every parent of cwd, so one of these in a shared temp folder would steer the session (D-03).
// LOADOUT_CLAUDE_PIN: a local run on another installed version (with LOADOUT_CLAUDE_BIN); the ledger and CI keep the pin.
export const CLAUDE_CODE_PIN = process.env.LOADOUT_CLAUDE_PIN || "2.1.323";

// Stops for live children, TUIs and sandboxes; run.ts runs them on SIGINT/SIGTERM (children are detached, so Ctrl-C reaches only the runner).
export const live = new Set<() => Promise<void>>();

// shortcut: the native-installer layout is assumed on every OS, set LOADOUT_CLAUDE_BIN where it differs (Phase 7 CI)
export function claudeBin(os: Os = realOs()): string {
  const o = os.env.LOADOUT_CLAUDE_BIN;
  return o ? o : pathFor(os.platform).join(os.homedir, ".local", "share", "claude", "versions", CLAUDE_CODE_PIN);
}

// shortcut: not all of .claude/ (Windows temp sits under the home that holds the real ~/.claude), widen if Claude Code loads more from parents
const STRAY = ["CLAUDE.md", "CLAUDE.local.md", ".mcp.json", join(".claude", "CLAUDE.md"), join(".claude", "rules")];

// Windows temp sits under the user's home, whose ~/.claude/CLAUDE.md would trip the check below, so spikes get their own root there.
export function spikeBase(os: Os = realOs()): string {
  return os.env.LOADOUT_SPIKE_TMP || (os.platform === "win32" ? `${os.env.SystemDrive || "C:"}\\loadout-spike-tmp` : tmpdir());
}

export async function createSandbox(base = spikeBase()): Promise<Sandbox> {
  for (let d = resolve(base); ; d = dirname(d)) {
    const hit = STRAY.map((n) => join(d, n)).find((f) => existsSync(f));
    if (hit) throw new Error(`${hit} would load into every spike session (D-03); remove it or set LOADOUT_SPIKE_TMP to a clean folder`);
    if (dirname(d) === d) break;
  }
  await mkdir(base, { recursive: true });
  const root = await mkdtemp(join(base, "loadout-spike-"));
  const sb = { root, home: join(root, "home"), cfg: join(root, "cfg"), project: join(root, "project"), fixtures: join(root, "fixtures") };
  for (const d of [sb.home, sb.cfg, sb.project, sb.fixtures, join(sb.home, "tmp")]) await mkdir(d);
  return sb;
}

export async function disposeSandbox(sb: Sandbox): Promise<void> {
  await rm(sb.root, { recursive: true, force: true });
}

// Used as the `extra` env of startProcess, so reducedEnv drops every other parent variable (D-01).
// The token is only for the session child, never for commands that write config (D-02).
export function sandboxEnv(sb: Sandbox, platform: NodeJS.Platform, token?: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    HOME: sb.home,
    CLAUDE_CONFIG_DIR: sb.cfg,
    DISABLE_AUTOUPDATER: "1",
    // Session tools (pip venvs, Claude Code's own temp) must not land in the real temp folder.
    TMPDIR: join(sb.home, "tmp"),
    // win32: same Bash tool set as Linux (RESEARCH Pitfall 6); reducedEnv drops ProgramFiles so Git Bash needs its path passed through.
    ...(platform === "win32"
      ? { USERPROFILE: sb.home, TMP: join(sb.home, "tmp"), TEMP: join(sb.home, "tmp"), CLAUDE_CODE_USE_POWERSHELL_TOOL: "0", ...(process.env.CLAUDE_CODE_GIT_BASH_PATH ? { CLAUDE_CODE_GIT_BASH_PATH: process.env.CLAUDE_CODE_GIT_BASH_PATH } : {}) }
      : {}),
    ...(token ? { CLAUDE_CODE_OAUTH_TOKEN: token } : {}),
    ...extra, // reducedEnv strips everything else, so tool-search and fork switches must come through here (RESEARCH Pitfall 8)
  };
}

export type Settings = { hooks: Record<string, unknown[]> };

// Exec-form args avoid shell quoting; if Claude Code ignores args, switch to a quoted command string (assumption A4).
export function cmdHook(probe: string, dir: string, event: string, o: { matcher?: string; args?: string[] } = {}) {
  return { ...(o.matcher !== undefined ? { matcher: o.matcher } : {}), hooks: [{ type: "command", command: probe, args: ["hook", event, "--dir", dir, ...(o.args ?? [])], timeout: 10 }] };
}

export function mcpHook(tool: string, input: Record<string, unknown>, o: { matcher?: string; timeout?: number } = {}) {
  return { ...(o.matcher !== undefined ? { matcher: o.matcher } : {}), hooks: [{ type: "mcp_tool", server: "probe", tool, input, timeout: o.timeout ?? 5 }] };
}

export function hookSettings(probe: string, dir: string, events: string[]): Settings {
  const hooks: Record<string, unknown[]> = {};
  for (const ev of events) hooks[ev] = [cmdHook(probe, dir, ev)];
  return { hooks };
}

export const writeSettings = (sb: Sandbox, settings: Settings) => writeJsonAtomic(join(sb.cfg, "settings.json"), settings);

export async function hookOut(sb: Sandbox, event: string, value: unknown): Promise<void> {
  const f = join(sb.fixtures, `hook-out.${event}.json`);
  if (value === undefined) await rm(f, { force: true });
  else await writeJsonAtomic(f, value);
}

// Must run after `claude mcp add`, which also writes this file.
export async function seedOnboarding(sb: Sandbox): Promise<void> {
  const f = join(sb.cfg, ".claude.json");
  const cur = ((await readJsonWithBak<Record<string, any>>(f))?.value ?? {}) as Record<string, any>;
  const key = await realpath(sb.project);
  await writeJsonAtomic(f, { ...cur, hasCompletedOnboarding: true, theme: "dark", projects: { ...cur.projects, [key]: { ...cur.projects?.[key], hasTrustDialogAccepted: true } } });
}

export async function installProbe(
  sb: Sandbox,
  probe: string,
  hooks: string[] | Settings,
  os: Os = realOs(),
  run: typeof runToEnd = runToEnd,
  mcpArgs: string[] = [],
): Promise<{ mcpList: string }> {
  await writeSettings(sb, Array.isArray(hooks) ? hookSettings(probe, sb.fixtures, hooks) : hooks);
  const opts = { os: { ...os, cwd: sb.project }, env: sandboxEnv(sb, os.platform) };
  const add = await run(claudeBin(os), ["mcp", "add", "--scope", "user", "--transport", "stdio", "probe", "--", probe, "mcp", "--dir", sb.fixtures, ...mcpArgs], opts);
  if (add.code !== 0) throw new Error(`claude mcp add failed (exit ${add.code}): ${add.stderr}`);
  const list = await run(claudeBin(os), ["mcp", "list"], opts);
  return { mcpList: list.stdout + list.stderr };
}

// autocrlf off: CRLF conversion on Windows would distort S15 merge judgments (RESEARCH Pitfall 6).
export const SANDBOX_GITCONFIG = "[user]\n\tname = loadout-spike\n\temail = spike@loadout.invalid\n[core]\n\tautocrlf = false\n";

// S3 needs a repo with one commit; the sandbox git identity keeps the real ~/.gitconfig out of it.
export async function gitProject(sb: Sandbox, os: Os = realOs(), run: typeof runToEnd = runToEnd): Promise<void> {
  await writeFileAtomic(join(sb.home, ".gitconfig"), SANDBOX_GITCONFIG);
  await writeFileAtomic(join(sb.project, "README.md"), "spike project\n");
  const opts = { os: { ...os, cwd: sb.project }, env: sandboxEnv(sb, os.platform) };
  for (const a of [["init"], ["add", "-A"], ["commit", "-m", "init"]]) {
    const r = await run("git", a, opts);
    if (r.code !== 0) throw new Error(`harness: git ${a[0]} failed: ${r.stderr}`);
  }
}
