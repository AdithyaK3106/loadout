import { PHASE_AGENT_KINDS, phaseAgentName } from "../runs/policies";
import { existsSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { type Os, realOs, resolvePaths } from "../../platform/paths";
import { readHookToken } from "../config";
import { verifyLibrary } from "../library/fetch";
import { registryDirFor } from "../registry/dirs";
import { loadRegistry, userItemsDir } from "../registry/load";
import { readLockState, verifyItems } from "../registry/lock";
import { stillOnAfterMigrate } from "../plugins/migrate";
import { hookEvents, hookTokens, loadoutHooks, staleMatchers } from "./hooks";
import { MIN_CLAUDE, claudeRunner, claudeVersion, readManifest, readSettings, semverGte, type Run } from "./install";

export interface Check { name: string; status: "ok" | "warn" | "fail"; detail: string; fix?: string }

const EVENTS = Object.keys(loadoutHooks("", "loadout"));

// Hooks and token: also the gateway's and the status line's own check (SIMPLIFY §11 backstop).
export async function hooksCheck(home: string, claude: string): Promise<Check> {
  try {
    const s = await readSettings(claude);
    const have = hookEvents(s);
    const missing = EVENTS.filter((e) => !have.includes(e));
    const old = staleMatchers(s);
    if (missing.length) return { name: "hooks", status: "fail", detail: `missing in settings.json: ${missing.join(", ")}`, fix: "run: loadout install" };
    if (old.length) return { name: "hooks", status: "fail", detail: `out of date (an older install): ${old.join(", ")}`, fix: "run: loadout install" };
    const token = await readHookToken(home); // read-only: doctor never creates state
    const stale = hookTokens(s).filter((t) => t !== token).length;
    if (stale) return { name: "hook token", status: "fail", detail: `${stale} hook(s) carry a token the gateway will reject`, fix: "run: loadout install (rotates and rewrites the token)" };
    return { name: "hooks", status: "ok", detail: `${have.length} events registered, token matches` };
  } catch (e) {
    return { name: "hooks", status: "fail", detail: e instanceof Error ? e.message : String(e) };
  }
}

// Read-only. `fail` means loadout cannot work; `warn` means it works but something is off.
// `filesOnly` is the start check's part (SIMPLIFY §11): no subprocess, nothing slow.
export async function doctor(o: { os?: Os; run?: Run; filesOnly?: boolean } = {}): Promise<Check[]> {
  const os = o.os ?? realOs();
  const { home, claude } = resolvePaths(os);
  const run = o.run ?? claudeRunner(os);
  const out: Check[] = [];
  const add = (name: string, status: Check["status"], detail: string, fix?: string) => out.push({ name, status, detail, ...(fix ? { fix } : {}) });

  const manifest = await readManifest(home);
  if (!manifest) add("install manifest", "fail", `no manifest in ${home}`, "run: loadout install");
  else add("install manifest", "ok", `installed ${manifest.installed_at}`);

  if (!o.filesOnly) try {
    const v = await claudeVersion(run);
    if (semverGte(v, MIN_CLAUDE)) add("claude code", "ok", v);
    else add("claude code", "fail", `${v} is older than ${MIN_CLAUDE}`, "update Claude Code");
  } catch (e) {
    add("claude code", "fail", e instanceof Error ? e.message : String(e), "install Claude Code or set LOADOUT_CLAUDE_BIN");
  }

  out.push(await hooksCheck(home, claude));

  const sl = manifest?.changes.find((c) => c.kind === "statusline") as { command: string } | undefined;
  if (sl && !o.filesOnly) {
    const cur = ((await readSettings(claude).catch(() => ({}))) as { statusLine?: { command?: string } }).statusLine?.command;
    add("status line", cur === sl.command ? "ok" : "warn", cur === sl.command ? "loadout status line is set" : "settings.json has a different status line than install set", "run: loadout install --statusline");
  }

  // MCP registration
  const mcp = o.filesOnly ? undefined : await run(["mcp", "get", "loadout"]).catch(() => undefined);
  if (o.filesOnly) {
  } else if (!mcp || mcp.code !== 0) add("mcp server", "fail", "loadout is not registered with Claude Code", "run: loadout install");
  else {
    const rec = manifest?.changes.find((c) => c.kind === "mcp") as { command: string } | undefined;
    if (!rec) add("mcp server", "ok", "registered");
    else if (!existsSync(rec.command)) add("mcp server", "fail", `registered, but ${rec.command} does not exist`, "run: loadout install");
    else if (!mcp.stdout.includes(rec.command)) add("mcp server", "warn", `registered, but not with the command install recorded (${rec.command})`, "run: loadout install");
    else add("mcp server", "ok", `registered: ${rec.command}`);
  }

  // Files
  add("scout agent", existsSync(join(claude, "agents", "loadout-scout.md")) ? "ok" : "fail", join(claude, "agents", "loadout-scout.md"), "run: loadout install");
  for (const k of PHASE_AGENT_KINDS) {
    const f = join(claude, "agents", `${phaseAgentName(k)}.md`);
    add(`agent ${phaseAgentName(k)}`, existsSync(f) ? "ok" : "fail", f, "run: loadout install");
  }

  // Registry, lock, library
  try {
    const reg = await loadRegistry(registryDirFor(os, home), userItemsDir(home));
    if (reg.warnings.length) add("registry", "fail", reg.warnings.join("; "), "fix the listed items, then loadout registry build");
    else add("registry", "ok", `${reg.items.size} items`);
    if (reg.userWarnings.length) add("user items", "warn", reg.userWarnings.join("; "), "fix or delete the file in registry/user-items");
    const ls = await readLockState(home);
    if (ls.state !== "ok") add("registry lock", "warn", ls.state === "absent" ? "no lock file; library content is not verified" : "lock file unreadable", "run: loadout registry build");
    else {
      const bad = (await verifyItems([...reg.items.keys()], reg, ls.lock, home)).bad.filter((b) => b.reason !== "content missing");
      if (bad.length) add("registry lock", "warn", `${bad.length} item(s) will not activate: ${bad.slice(0, 3).map((b) => `${b.id} (${b.reason})`).join(", ")}`, "run: loadout registry build");
      else add("registry lock", "ok", "matches the library");
    }
    const lib = o.filesOnly ? [] : await verifyLibrary(home, reg);
    const missing = lib.filter((l) => l.status === "missing").length;
    const changed = lib.filter((l) => l.status === "changed").length;
    if (changed) add("library", "warn", `${changed} pinned item(s) differ from their pin`, "run: loadout library sync");
    else if (missing) add("library", "warn", `${missing} pinned item(s) not fetched yet`, "run: loadout library sync");
    else add("library", "ok", `${lib.length} pinned item(s) present`);
  } catch (e) {
    add("registry", "fail", e instanceof Error ? e.message : String(e));
  }

  // FR-S6: the data folder must not be writable by others
  if (os.platform !== "win32") {
    const st = await stat(home).catch(() => undefined);
    if (st && (st.mode & 0o022) !== 0) add("data folder", "fail", `${home} is writable by other users`, `run: chmod go-w ${home}`);
    else if (st) add("data folder", "ok", "owner-only writes");
  }
  if (o.filesOnly) return out;

  // Leftover links from dead sessions
  const skills = await readdir(join(claude, "skills")).catch(() => [] as string[]);
  const agents = await readdir(join(claude, "agents")).catch(() => [] as string[]);
  const own = new Set(PHASE_AGENT_KINDS.map((k) => `${phaseAgentName(k)}.md`)); // installed, not linked (DOGFOOD #84)
  const los = [...skills, ...agents.filter((n) => !own.has(n))].filter((n) => n.startsWith("lo-"));
  add("active links", "ok", los.length ? `${los.length} lo-* entries present (normal while a session runs; \`loadout gc\` clears stale ones)` : "none");

  // DOGFOOD #46: an account-synced plugin loadout copied but the user has not switched off yet loads its skills twice.
  const twice = await stillOnAfterMigrate({ home, claude }, os.cwd).catch(() => []);
  if (twice.length) add("migrated plugins", "warn", `still on in your claude.ai account, so their skills load twice: ${twice.join(", ")}`, "switch them off in your claude.ai plugin settings or with /skills in Claude Code, or run: loadout plugins restore <name>");
  out.push(...(await (await import("../agy/doctor")).doctorAgy(os)));
  return out;
}

export const worst = (c: Check[]): "ok" | "warn" | "fail" => (c.some((x) => x.status === "fail") ? "fail" : c.some((x) => x.status === "warn") ? "warn" : "ok");
