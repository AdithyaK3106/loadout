import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { doctor, worst } from "../../../src/core/install/doctor";
import { ALLOW_TOOLS, hookEvents, hookTokens, mergeHooks, removeHooks } from "../../../src/core/install/hooks";
import { type Run, copyRegistry, install, manifestFile, uninstall, sha } from "../../../src/core/install/install";
import { PHASE_AGENT_KINDS } from "../../../src/core/runs/policies";
import { installCmd } from "../../../src/cli/registry";
import { migratePlugin } from "../../../src/core/plugins/migrate";
import { activateSkills } from "../../../src/core/activators/skills";
import { commandLine } from "../../../src/core/install/hooks";
import { realOs } from "../../../src/platform/paths";

const cl = (...p: string[]) => commandLine(p, process.platform);
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

// A stand-in for the claude CLI that remembers MCP registrations.
function fakeClaude(version = "2.1.323") {
  const calls: string[][] = [];
  const mcp = new Map<string, unknown>();
  const run: Run = async (args) => {
    calls.push(args);
    if (args[0] === "--version") return { code: 0, stdout: `${version} (Claude Code)\n`, stderr: "" };
    if (args[0] === "mcp" && args[1] === "add-json") return mcp.set(args[4]!, JSON.parse(args[5]!)), { code: 0, stdout: "", stderr: "" };
    if (args[0] === "mcp" && args[1] === "remove") return { code: mcp.delete(args[4]!) ? 0 : 1, stdout: "", stderr: "" };
    if (args[0] === "mcp" && args[1] === "get") return { code: mcp.has(args[2]!) ? 0 : 1, stdout: mcp.has(args[2]!) ? `loadout:\n  Command: ${(mcp.get(args[2]!) as { command?: string }).command}\n  Args: ${((mcp.get(args[2]!) as { args?: string[] }).args ?? []).join(" ")}\n` : "", stderr: "" };
    return { code: 1, stdout: "", stderr: "unknown" };
  };
  return { run, calls, mcp };
}

function env() {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "inst-")));
  dirs.push(d);
  const home = path.join(d, "home");
  const claude = path.join(d, "claude");
  fs.mkdirSync(claude);
  const o = { ...realOs(), env: { ...process.env, LOADOUT_HOME: home, CLAUDE_CONFIG_DIR: claude }, cwd: d };
  const settings = () => JSON.parse(fs.readFileSync(path.join(claude, "settings.json"), "utf8"));
  return { d, home, claude, os: o, settings };
}
const USER_HOOK = { matcher: "Bash", hooks: [{ type: "command", command: "echo mine" }] };
const ORIGINAL = { theme: "dark", permissions: { allow: ["Bash(ls)"] }, hooks: { PreToolUse: [USER_HOOK], Stop: [{ hooks: [{ type: "command", command: "echo bye" }] }] } };

describe("hooks merge", () => {
  test("merge keeps the user's hooks, remove restores them exactly, merge twice does not double", () => {
    const m1 = mergeHooks(ORIGINAL, "tok1");
    expect(hookEvents(m1)).toEqual(["PostToolUse", "PostToolUseFailure", "PreToolUse", "Stop", "SubagentStart", "SubagentStop", "UserPromptSubmit"]);
    expect(hookEvents(mergeHooks(ORIGINAL, "t", "/bin/loadout"))).toEqual(["PostToolUse", "PostToolUseFailure", "PreToolUse", "SessionEnd", "SessionStart", "Stop", "SubagentStart", "SubagentStop", "UserPromptSubmit"]);
    expect((m1.hooks as any).PreToolUse[0]).toEqual(USER_HOOK);
    const m2 = mergeHooks(m1, "tok2");
    expect(hookTokens(m2)).toEqual(Array(7).fill("tok2"));
    expect((m2.hooks as any).PreToolUse).toHaveLength(2);
    expect(removeHooks(m2)).toEqual(ORIGINAL);
    expect(removeHooks({ theme: "x" })).toEqual({ theme: "x" });
    expect(removeHooks(mergeHooks({}, "t"))).toEqual({});
  });
  test("phase launches reach the guard and their failures reach the gateway", () => {
    const h = mergeHooks({}, "t").hooks as any;
    const m = (ev: string) => new RegExp(h[ev][0].matcher);
    for (const tool of ["Agent", "Task"]) {
      expect(m("PreToolUse").test(tool)).toBe(true);
      expect(m("PostToolUseFailure").test(tool)).toBe(true);
    }
    expect(m("PostToolUseFailure").test("Bash")).toBe(true);
  });
  test("loadout_call is never in the allow list", () => expect(ALLOW_TOOLS.some((t) => t.endsWith("loadout_call"))).toBe(false));
});

describe("install", () => {
  test("dry run changes nothing", async () => {
    const t = env();
    const c = fakeClaude();
    const lines = await install({ os: t.os, run: c.run, dryRun: true });
    expect(lines.some((l) => l.startsWith("would register the MCP server"))).toBe(true);
    expect(fs.existsSync(t.home)).toBe(false);
    expect(fs.existsSync(path.join(t.claude, "settings.json"))).toBe(false);
    expect(c.mcp.size).toBe(0);
  });
  test("installs into the given folders only, keeps existing settings, writes the manifest", async () => {
    const t = env();
    fs.writeFileSync(path.join(t.claude, "settings.json"), JSON.stringify(ORIGINAL));
    const c = fakeClaude();
    await install({ os: t.os, run: c.run });
    const s = t.settings();
    expect(s.theme).toBe("dark");
    expect(s.hooks.PreToolUse[0]).toEqual(USER_HOOK);
    expect(hookEvents(s)).toHaveLength(9);
    expect(fs.existsSync(path.join(t.claude, "agents", "loadout-scout.md"))).toBe(true);
    expect(fs.existsSync(path.join(t.home, "registry", "registry.lock.json"))).toBe(true);
    expect(fs.existsSync(path.join(t.home, "registry", "index.json"))).toBe(true);
    const reg = c.mcp.get("loadout") as any;
    expect(reg).toMatchObject({ type: "stdio", env: { LOADOUT_HOME: t.home, CLAUDE_CONFIG_DIR: t.claude } });
    const m = JSON.parse(fs.readFileSync(manifestFile(t.home), "utf8"));
    expect([...new Set(m.changes.map((x: any) => x.kind))].sort()).toEqual(["file", "mcp", "settings-hooks"]);
    expect(fs.readdirSync(path.join(t.home, "backups"))).toHaveLength(1);
    expect(JSON.parse(fs.readFileSync(m.backups[0], "utf8"))).toEqual(ORIGINAL);
    // The token in the hooks is the one the gateway reads.
    expect(hookTokens(s)[0]).toBe(JSON.parse(fs.readFileSync(path.join(t.home, "config.json"), "utf8")).hook_token);
  });
  test("an install over an older one (its manifest has no phase agents) writes every lo-phase agent", async () => {
    const t = env();
    const c = fakeClaude();
    await install({ os: t.os, run: c.run });
    const m = JSON.parse(fs.readFileSync(manifestFile(t.home), "utf8"));
    m.changes = m.changes.filter((x: any) => !String(x.path ?? "").includes("lo-phase-"));
    fs.writeFileSync(manifestFile(t.home), JSON.stringify(m));
    for (const f of fs.readdirSync(path.join(t.claude, "agents"))) if (f.startsWith("lo-phase-")) fs.rmSync(path.join(t.claude, "agents", f));
    await install({ os: t.os, run: c.run });
    for (const k of PHASE_AGENT_KINDS) expect(fs.existsSync(path.join(t.claude, "agents", `lo-phase-${k}.md`)), k).toBe(true);
    const files = JSON.parse(fs.readFileSync(manifestFile(t.home), "utf8")).changes.map((x: any) => String(x.path ?? ""));
    for (const k of PHASE_AGENT_KINDS) expect(files.some((f: string) => f.endsWith(`lo-phase-${k}.md`)), k).toBe(true);
  });
  test("a second install replaces, never doubles, and rotates the token", async () => {
    const t = env();
    const c = fakeClaude();
    await install({ os: t.os, run: c.run });
    const first = hookTokens(t.settings())[0];
    await install({ os: t.os, run: c.run });
    expect(hookTokens(t.settings())).toHaveLength(7); // only the mcp_tool hooks carry the token
    expect(hookTokens(t.settings())[0]).not.toBe(first);
    expect(c.mcp.size).toBe(1);
  });
  test("refuses invalid settings.json and an old Claude Code, changing nothing", async () => {
    const t = env();
    fs.writeFileSync(path.join(t.claude, "settings.json"), "{ not json");
    await expect(install({ os: t.os, run: fakeClaude().run })).rejects.toThrow(/not valid JSON/);
    expect(fs.existsSync(t.home)).toBe(false);
    expect(fs.readFileSync(path.join(t.claude, "settings.json"), "utf8")).toBe("{ not json");
    const t2 = env();
    await expect(install({ os: t2.os, run: fakeClaude("2.0.1").run })).rejects.toMatchObject({ code: "LO-503" });
    await expect(install({ os: t2.os, run: async () => ({ code: 127, stdout: "", stderr: "" }) })).rejects.toMatchObject({ code: "LO-503" });
    expect(fs.existsSync(t2.home)).toBe(false);
  });
  test("a failed MCP registration leaves a manifest so uninstall can still clean up", async () => {
    const t = env();
    const c = fakeClaude();
    const failing: Run = (a) => (a[1] === "add-json" ? Promise.resolve({ code: 1, stdout: "", stderr: "boom" }) : c.run(a));
    await expect(install({ os: t.os, run: failing })).rejects.toThrow(/add-json failed/);
    expect(fs.existsSync(manifestFile(t.home))).toBe(true);
    await uninstall({ os: t.os, run: c.run });
    expect(fs.existsSync(path.join(t.claude, "agents", "loadout-scout.md"))).toBe(false);
  });
});

describe("uninstall", () => {
  test("puts settings back exactly, removes the scout and the MCP entry, keeps data", async () => {
    const t = env();
    fs.writeFileSync(path.join(t.claude, "settings.json"), JSON.stringify(ORIGINAL));
    const c = fakeClaude();
    await install({ os: t.os, run: c.run, allowTools: true });
    expect(t.settings().permissions.allow).toEqual(["Bash(ls)", ...ALLOW_TOOLS]);
    await uninstall({ os: t.os, run: c.run });
    expect(t.settings()).toEqual(ORIGINAL);
    expect(fs.existsSync(path.join(t.claude, "agents", "loadout-scout.md"))).toBe(false);
    expect(c.mcp.size).toBe(0);
    expect(fs.existsSync(path.join(t.home, "registry"))).toBe(true);
    expect(fs.existsSync(manifestFile(t.home))).toBe(false);
    expect((await uninstall({ os: t.os, run: c.run })).join()).toContain("nothing to uninstall");
  });
  test("an edited scout file is kept", async () => {
    const t = env();
    const c = fakeClaude();
    await install({ os: t.os, run: c.run });
    fs.appendFileSync(path.join(t.claude, "agents", "loadout-scout.md"), "\nmine");
    expect((await uninstall({ os: t.os, run: c.run })).join("\n")).toContain("edited after install");
    expect(fs.existsSync(path.join(t.claude, "agents", "loadout-scout.md"))).toBe(true);
  });
  test("remove-data deletes the data folder, but only the one the manifest recorded", async () => {
    const t = env();
    const c = fakeClaude();
    await install({ os: t.os, run: c.run });
    const other = { ...t.os, env: { ...t.os.env, LOADOUT_HOME: path.join(t.d, "other") } };
    fs.mkdirSync(path.join(t.d, "other", "state"), { recursive: true });
    fs.copyFileSync(manifestFile(t.home), manifestFile(path.join(t.d, "other")));
    await expect(uninstall({ os: other, run: c.run, removeData: true })).rejects.toThrow(/refusing to remove/);
    expect(fs.existsSync(path.join(t.d, "other"))).toBe(true);
    await uninstall({ os: t.os, run: c.run, removeData: true });
    expect(fs.existsSync(t.home)).toBe(false);
  });
});

describe("doctor", () => {
  test("fails before install, passes (with a library warning) after, and notices a stale token", async () => {
    const t = env();
    const c = fakeClaude();
    expect(worst(await doctor({ os: t.os, run: c.run }))).toBe("fail");
    await install({ os: t.os, run: c.run });
    const checks = await doctor({ os: t.os, run: c.run });
    expect(checks.filter((x) => x.status === "fail")).toEqual([]);
    expect(worst(checks)).toBe("warn");
    expect(checks.find((x) => x.name === "library")).toMatchObject({ status: "warn" });
    expect(checks.filter((x) => x.status === "fail")).toEqual([]);
    const cfgFile = path.join(t.home, "config.json");
    fs.writeFileSync(cfgFile, JSON.stringify({ hook_token: "f".repeat(32) }));
    expect((await doctor({ os: t.os, run: c.run })).find((x) => x.name === "hook token")).toMatchObject({ status: "fail" });
  });
  test("reports a missing registration, a missing hook and a group-writable data folder", async () => {
    const t = env();
    const c = fakeClaude();
    await install({ os: t.os, run: c.run });
    c.mcp.clear();
    const s = t.settings();
    delete s.hooks.PreToolUse;
    fs.writeFileSync(path.join(t.claude, "settings.json"), JSON.stringify(s));
    if (process.platform !== "win32") fs.chmodSync(t.home, 0o777);
    const checks = await doctor({ os: t.os, run: c.run });
    expect(checks.find((x) => x.name === "mcp server")!.status).toBe("fail");
    expect(checks.find((x) => x.name === "hooks")!.detail).toContain("PreToolUse");
    if (process.platform !== "win32") expect(checks.find((x) => x.name === "data folder")!.status).toBe("fail");
  });
});

describe("cli", () => {
  test("unknown options and an old uninstall flag are usage errors", async () => {
    const t = env();
    expect(await installCmd("install", ["--nope"], t.os)).toBe(2);
    expect(await installCmd("uninstall", ["--remove-data"], t.os)).toBe(2);
    expect(await installCmd("doctor", ["--dry-run"], t.os)).toBe(2);
  });
});

describe("review fixes", () => {
  test("odd settings shapes are refused before anything changes; a user hook sharing an entry with ours survives removal", async () => {
    const t = env();
    for (const bad of [{ hooks: { PreToolUse: {} } }, { hooks: [] }, { permissions: { allow: "x" } }]) {
      fs.writeFileSync(path.join(t.claude, "settings.json"), JSON.stringify(bad));
      await expect(install({ os: t.os, run: fakeClaude().run })).rejects.toThrow(/settings\.json:/);
      expect(fs.existsSync(t.home)).toBe(false);
    }
    const mixed = { hooks: { Stop: [{ hooks: [{ type: "command", command: "mine" }, { type: "command", command: "x", statusMessage: "loadout: gate" }] }] } };
    expect(removeHooks(mixed)).toEqual({ hooks: { Stop: [{ hooks: [{ type: "command", command: "mine" }] }] } });
    // C14: a user hook whose message merely starts with "loadout" is not ours
    const user = { hooks: { Stop: [{ hooks: [{ type: "command", command: "x", statusMessage: "loadout: my own thing" }] }] } };
    expect(removeHooks(user)).toEqual(user);
  });
  test("a token that cannot be saved puts the old settings back", async () => {
    const t = env();
    const c = fakeClaude();
    await install({ os: t.os, run: c.run });
    const before = fs.readFileSync(path.join(t.claude, "settings.json"), "utf8");
    fs.rmSync(path.join(t.home, "config.json"));
    fs.mkdirSync(path.join(t.home, "config.json")); // a directory where the file should go: the write fails
    await expect(install({ os: t.os, run: c.run })).rejects.toThrow();
    expect(fs.readFileSync(path.join(t.claude, "settings.json"), "utf8")).toBe(before);
  });
  test("reinstall keeps the first backup, which holds the user's original settings", async () => {
    const t = env();
    fs.writeFileSync(path.join(t.claude, "settings.json"), JSON.stringify(ORIGINAL));
    const c = fakeClaude();
    await install({ os: t.os, run: c.run });
    await install({ os: t.os, run: c.run });
    const m = JSON.parse(fs.readFileSync(manifestFile(t.home), "utf8"));
    expect(m.backups).toHaveLength(2);
    expect(JSON.parse(fs.readFileSync(m.backups[0], "utf8"))).toEqual(ORIGINAL);
  });
  test("a registry item dropped upstream does not linger after a reinstall", async () => {
    const t = env();
    const c = fakeClaude();
    await install({ os: t.os, run: c.run });
    fs.writeFileSync(path.join(t.home, "registry", "items", "stale.yaml"), "id: stale/x\ntype: skill\nname: S\nsummary: s\ntrust: vetted\ntier: dormant\nactivation: {}\n");
    await install({ os: t.os, run: c.run });
    expect(fs.existsSync(path.join(t.home, "registry", "items", "stale.yaml"))).toBe(false);
  });
  test("uninstall --remove-data checks the data folder before changing anything", async () => {
    const t = env();
    const c = fakeClaude();
    await install({ os: t.os, run: c.run });
    const m = JSON.parse(fs.readFileSync(manifestFile(t.home), "utf8"));
    fs.writeFileSync(manifestFile(t.home), JSON.stringify({ ...m, home: path.join(t.d, "elsewhere") }));
    await expect(uninstall({ os: t.os, run: c.run, removeData: true })).rejects.toThrow(/nothing was changed/);
    expect(hookEvents(t.settings())).toHaveLength(9);
    expect(c.mcp.size).toBe(1);
  });
  test("doctor creates nothing: no data folder, no token file", async () => {
    const t = env();
    await doctor({ os: t.os, run: fakeClaude().run });
    expect(fs.existsSync(t.home)).toBe(false);
  });
  test("doctor flags a registered gateway whose binary is gone or whose command differs", async () => {
    const t = env();
    const c = fakeClaude();
    await install({ os: t.os, run: c.run, gateway: { command: process.execPath, args: ["gateway"] } });
    expect((await doctor({ os: t.os, run: c.run })).find((x) => x.name === "mcp server")).toMatchObject({ status: "ok" });
    c.mcp.set("loadout", { command: "/somewhere/else" });
    expect((await doctor({ os: t.os, run: c.run })).find((x) => x.name === "mcp server")).toMatchObject({ status: "warn" });
    const m = JSON.parse(fs.readFileSync(manifestFile(t.home), "utf8"));
    m.changes.find((x: any) => x.kind === "mcp").command = "/no/such/binary";
    fs.writeFileSync(manifestFile(t.home), JSON.stringify(m));
    expect((await doctor({ os: t.os, run: c.run })).find((x) => x.name === "mcp server")).toMatchObject({ status: "fail" });
  });
});

describe("slice 8 install", () => {
  test("session hooks use the binary's absolute path; slash commands are written, user-only, and removed again", async () => {
    const t = env();
    const c = fakeClaude();
    await install({ os: t.os, run: c.run, gateway: { command: "/opt/lo bin/loadout", args: ["gateway"] } });
    const s = t.settings();
    expect(s.hooks.SessionStart[0].hooks[0]).toMatchObject({ type: "command", command: `${cl("/opt/lo bin/loadout")} hook session-start`, statusMessage: "loadout: session" });
    expect(s.hooks.SessionStart[0].matcher).toBe("startup|clear|resume|compact");
    expect(s.hooks.SessionEnd[0].hooks[0].command).toBe(`${cl("/opt/lo bin/loadout")} hook session-end`);
    for (const n of ["loadout-status", "loadout-why", "loadout-off", "loadout-on"]) {
      const f = fs.readFileSync(path.join(t.claude, "skills", n, "SKILL.md"), "utf8");
      expect(f).toContain("disable-model-invocation: true");
      expect(f).toContain(`name: ${n}`);
    }
    expect(fs.readFileSync(path.join(t.claude, "skills", "loadout-why", "SKILL.md"), "utf8")).toContain("allowed-tools: mcp__loadout__loadout_why");
    const mineFile = path.join(t.claude, "skills", "loadout-off", "SKILL.md");
    const ours = fs.readFileSync(mineFile, "utf8");
    fs.writeFileSync(mineFile, "---\nname: loadout-off\ndescription: my own\n---\nmine, I use loadout too\n"); // C8: mentioning loadout is not ours
    await install({ os: t.os, run: c.run, gateway: { command: "/opt/lo bin/loadout", args: ["gateway"] } });
    expect(fs.readFileSync(mineFile, "utf8")).toContain("mine"); // a user's own skill is kept
    fs.writeFileSync(mineFile, ours);
    expect(fs.readFileSync(path.join(t.claude, "skills", "loadout-on", "SKILL.md"), "utf8")).toContain(`${cl("/opt/lo bin/loadout")} on --project`);
    await uninstall({ os: t.os, run: c.run });
    expect(fs.readdirSync(path.join(t.claude, "skills"))).toEqual([]);
    expect(fs.existsSync(path.join(t.claude, "agents"))).toBe(true); // not ours to remove
  });
  test("--statusline wraps the user's status line and uninstall puts it back exactly", async () => {
    const t = env();
    const mine = { type: "command", command: "echo it's mine", padding: 2 };
    fs.writeFileSync(path.join(t.claude, "settings.json"), JSON.stringify({ ...ORIGINAL, statusLine: mine }));
    const c = fakeClaude();
    const g = { gateway: { command: "/opt/loadout", args: ["gateway"] } };
    await install({ os: t.os, run: c.run, statusline: true, ...g });
    expect(t.settings().statusLine).toEqual({ type: "command", command: `${cl("/opt/loadout")} statusline --wrap ${cl("echo it's mine")}`, padding: 0 });
    await install({ os: t.os, run: c.run, statusline: true, ...g }); // reinstall must not wrap itself
    expect(t.settings().statusLine.command).toBe(`${cl("/opt/loadout")} statusline --wrap ${cl("echo it's mine")}`);
    expect((await doctor({ os: t.os, run: c.run })).find((x) => x.name === "status line")).toMatchObject({ status: "ok" });
    await uninstall({ os: t.os, run: c.run });
    expect(t.settings()).toEqual({ ...ORIGINAL, statusLine: mine });
  });
  test("no existing status line: it is set, then removed; a status line changed after install is kept", async () => {
    const t = env();
    const c = fakeClaude();
    await install({ os: t.os, run: c.run, statusline: true, gateway: { command: "/opt/loadout", args: ["gateway"] } });
    expect(t.settings().statusLine.command).toBe(`${cl("/opt/loadout")} statusline`);
    await uninstall({ os: t.os, run: c.run });
    expect(t.settings().statusLine).toBeUndefined();
    const t2 = env();
    await install({ os: t2.os, run: c.run, statusline: true });
    const s = t2.settings();
    fs.writeFileSync(path.join(t2.claude, "settings.json"), JSON.stringify({ ...s, statusLine: { type: "command", command: "other" } }));
    expect((await uninstall({ os: t2.os, run: c.run })).join("\n")).toContain("kept the status line");
    expect(t2.settings().statusLine.command).toBe("other");
  });
  test("a status line the user set after our install is the new previous on reinstall, not lost", async () => {
    const t = env();
    const c = fakeClaude();
    const g = { gateway: { command: "/opt/loadout", args: ["gateway"] } };
    await install({ os: t.os, run: c.run, statusline: true, ...g });
    const s = t.settings();
    const theirs = { type: "command", command: "newer-one" };
    fs.writeFileSync(path.join(t.claude, "settings.json"), JSON.stringify({ ...s, statusLine: theirs }));
    await install({ os: t.os, run: c.run, statusline: true, ...g });
    expect(t.settings().statusLine.command).toBe(`${cl("/opt/loadout")} statusline --wrap ${cl("newer-one")}`);
    await uninstall({ os: t.os, run: c.run });
    expect(t.settings().statusLine).toEqual(theirs);
  });
  test("an install without --statusline leaves statusLine alone", async () => {
    const t = env();
    fs.writeFileSync(path.join(t.claude, "settings.json"), JSON.stringify({ statusLine: { type: "command", command: "mine" } }));
    await install({ os: t.os, run: fakeClaude().run });
    expect(t.settings().statusLine.command).toBe("mine");
  });
  test("doctor asks for a reinstall when a loadout hook's matcher is out of date", async () => {
    const t = env();
    const c = fakeClaude();
    await install({ os: t.os, run: c.run });
    expect((await doctor({ os: t.os, run: c.run })).find((x) => x.name === "hooks")).toMatchObject({ status: "ok" });
    const s = t.settings();
    s.hooks.PostToolUseFailure.find((e: any) => e.hooks.some((h: any) => h.statusMessage?.startsWith("loadout"))).matcher = "^Bash$"; // an install from before Agent|Task
    fs.writeFileSync(path.join(t.claude, "settings.json"), JSON.stringify(s));
    const h = (await doctor({ os: t.os, run: c.run })).find((x) => x.name === "hooks")!;
    expect(h).toMatchObject({ status: "fail", fix: "run: loadout install" });
    expect(h.detail).toContain("PostToolUseFailure");
  });
  test("doctor asks for a reinstall when the session hooks are missing", async () => {
    const t = env();
    const c = fakeClaude();
    await install({ os: t.os, run: c.run });
    const s = t.settings();
    delete s.hooks.SessionStart;
    fs.writeFileSync(path.join(t.claude, "settings.json"), JSON.stringify(s));
    expect((await doctor({ os: t.os, run: c.run })).find((x) => x.name === "hooks")!.detail).toContain("SessionStart");
  });
});

describe("claudeRunner environment", () => {
  test.skipIf(process.platform === "win32")("CLAUDE_CONFIG_DIR reaches the claude command", async () => {
    const { claudeRunner } = await import("../../../src/core/install/install");
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "run-"));
    try {
      const bin = path.join(d, "claude");
      fs.writeFileSync(bin, '#!/bin/sh\necho "cfg=$CLAUDE_CONFIG_DIR other=$SECRET_THING"\n', { mode: 0o755 });
      const o = { ...realOs(), env: { ...process.env, LOADOUT_CLAUDE_BIN: bin, CLAUDE_CONFIG_DIR: "/some/cfg", SECRET_THING: "x" } };
      const r = await claudeRunner(o)(["anything"]);
      expect(r.stdout.trim()).toBe("cfg=/some/cfg other=");
    } finally {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });
});

describe("DOGFOOD #80: uninstall", () => {
  test("switches migrated plugins back on before removing the data, and releases links of dead sessions", async () => {
    const e = env();
    const inst = path.join(e.claude, "plugins", "cache", "mkt", "fancy", "1.0");
    fs.mkdirSync(path.join(inst, "skills", "alpha"), { recursive: true });
    fs.writeFileSync(path.join(inst, "skills", "alpha", "SKILL.md"), "---\nname: alpha\n---\nbody\n");
    fs.writeFileSync(path.join(e.claude, "plugins", "installed_plugins.json"), JSON.stringify({ plugins: { "fancy@mkt": [{ scope: "user", installPath: inst }] } }));
    fs.writeFileSync(path.join(e.claude, "settings.json"), JSON.stringify({ enabledPlugins: { "fancy@mkt": true } }));
    const claude = fakeClaude();
    await install({ os: e.os, run: claude.run });
    await migratePlugin({ home: e.home, claude: e.claude }, e.os, "fancy@mkt");
    expect(e.settings().enabledPlugins["fancy@mkt"]).toBe(false);
    // a link left by a killed session
    await activateSkills(["plugin/fancy-mkt/alpha"], { home: e.home, claude: e.claude, sessionId: "dead", pid: 2 ** 22 - 1 });
    const lines = await uninstall({ os: e.os, run: claude.run, removeData: true });
    expect(e.settings().enabledPlugins["fancy@mkt"]).toBe(true);
    expect(lines.join("\n")).toContain("fancy@mkt");
    expect(fs.readdirSync(path.join(e.claude, "skills")).filter((n) => n.startsWith("lo-"))).toEqual([]);
  });
  test("without --remove-data, links of dead sessions still go", async () => {
    const e = env();
    const claude = fakeClaude();
    await install({ os: e.os, run: claude.run });
    fs.cpSync("test/fixtures/library", path.join(e.home, "library"), { recursive: true });
    await activateSkills(["obra/superpowers/test-driven-development"], { home: e.home, claude: e.claude, sessionId: "dead", pid: 2 ** 22 - 1 });
    await uninstall({ os: e.os, run: claude.run });
    expect(fs.readdirSync(path.join(e.claude, "skills")).filter((n) => n.startsWith("lo-"))).toEqual([]);
  });
  test("every pre-allowed tool is one the gateway serves", () => {
    const server = fs.readFileSync("src/gateway/server.ts", "utf8");
    expect(ALLOW_TOOLS.filter((t) => !server.includes(`"${t.replace("mcp__loadout__", "")}"`))).toEqual([]);
  });
});

test("DOGFOOD #84: the installed phase agents are not active links", async () => {
  const e = env();
  const claude = fakeClaude();
  await install({ os: e.os, run: claude.run });
  const links = (await doctor({ os: e.os, run: claude.run })).find((c) => c.name === "active links")!;
  expect(links.detail).toBe("none");
});

describe("C-section install fixes", () => {
  test("C4: copyRegistry refuses a source inside the target and swaps in the new copy", async () => {
    const t = env();
    fs.mkdirSync(path.join(t.home, "registry", "items"), { recursive: true });
    await expect(copyRegistry(t.home, t.home)).rejects.toThrow(/onto itself/);
    expect(fs.existsSync(path.join(t.home, "registry", "items"))).toBe(true);
    const src = path.join(t.d, "src", "registry");
    fs.mkdirSync(path.join(src, "items"), { recursive: true });
    fs.writeFileSync(path.join(src, "items", "a.yaml"), "x");
    fs.writeFileSync(path.join(src, "lexicon.yaml"), "y");
    fs.writeFileSync(path.join(t.home, "registry", "items", "stale.yaml"), "z");
    await copyRegistry(path.join(t.d, "src"), t.home);
    expect(fs.readdirSync(path.join(t.home, "registry", "items"))).toEqual(["a.yaml"]);
    expect(fs.existsSync(path.join(t.home, "registry", "items.new"))).toBe(false);
  });
  test("C5: remove-data refuses a data folder that contains the Claude config", async () => {
    const t = env();
    const c = fakeClaude();
    const o = { ...t.os, env: { ...t.os.env, LOADOUT_HOME: t.d } }; // t.d holds t.claude
    await install({ os: o, run: c.run });
    await expect(uninstall({ os: o, run: c.run, removeData: true })).rejects.toThrow(/refusing to remove/);
    expect(fs.existsSync(t.claude)).toBe(true);
  });
  test("C15: settings backups are pruned to the last few", async () => {
    const t = env();
    const c = fakeClaude();
    fs.writeFileSync(path.join(t.claude, "settings.json"), "{}");
    for (let i = 0; i < 8; i++) {
      await install({ os: t.os, run: c.run });
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(fs.readdirSync(path.join(t.home, "backups")).length).toBe(6); // newest 5 plus the pre-install one
    const m = JSON.parse(fs.readFileSync(manifestFile(t.home), "utf8"));
    expect(m.backups.length).toBe(6);
    expect(fs.existsSync(m.backups[0])).toBe(true);
  });
  test("B: the first (pre-install) backup survives pruning", async () => {
    const t = env();
    const c = fakeClaude();
    fs.writeFileSync(path.join(t.claude, "settings.json"), JSON.stringify(ORIGINAL));
    for (let i = 0; i < 9; i++) {
      await install({ os: t.os, run: c.run });
      await new Promise((r) => setTimeout(r, 5));
    }
    const m = JSON.parse(fs.readFileSync(manifestFile(t.home), "utf8"));
    expect(JSON.parse(fs.readFileSync(m.backups[0], "utf8"))).toEqual(ORIGINAL);
  });
  test("a command an earlier version installed is removed on reinstall, unless the user edited it", async () => {
    const t = env();
    const c = fakeClaude();
    await install({ os: t.os, run: c.run });
    const m = JSON.parse(fs.readFileSync(manifestFile(t.home), "utf8"));
    const old = ["loadout-pin", "loadout-doctor"].map((n) => path.join(t.claude, "skills", n, "SKILL.md"));
    for (const f of old) {
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, "old command\n");
      m.changes.push({ kind: "file", path: f, sha256: sha("old command\n") });
    }
    fs.writeFileSync(manifestFile(t.home), JSON.stringify(m));
    fs.writeFileSync(old[1]!, "my edit\n");
    await install({ os: t.os, run: c.run });
    expect(fs.existsSync(old[0]!)).toBe(false);
    expect(fs.readFileSync(old[1]!, "utf8")).toBe("my edit\n");
  });
  test("A: our own command skills are replaced after the manifest is lost; a user's skill is kept", async () => {
    const t = env();
    const c = fakeClaude();
    await install({ os: t.os, run: c.run });
    const load = path.join(t.claude, "skills", "loadout-off", "SKILL.md");
    const status = path.join(t.claude, "skills", "loadout-status", "SKILL.md");
    fs.writeFileSync(load, fs.readFileSync(load, "utf8").replace("Run this command", "Run this OLD command")); // stale text, marker intact
    fs.writeFileSync(status, "---\nname: loadout-status\n---\nmy own, mentions loadout\n");
    fs.rmSync(manifestFile(t.home));
    await install({ os: t.os, run: c.run });
    expect(fs.readFileSync(load, "utf8")).not.toContain("OLD");
    expect(fs.readFileSync(status, "utf8")).toContain("my own");
  });
});

describe("review: lock repair and install", () => {
  test("a missing lock is repaired by registry build, which doctor --fix runs", async () => {
    const { repairs } = await import("../../../src/core/install/fix");
    const { registryCmd } = await import("../../../src/cli/registry");
    const t = env();
    const c = fakeClaude();
    await install({ os: t.os, run: c.run });
    fs.rmSync(path.join(t.home, "registry", "registry.lock.json"));
    const lock = (await doctor({ os: t.os, run: c.run })).find((x) => x.name === "registry lock")!;
    expect(lock.fix).toBe("run: loadout registry build");
    expect(repairs([lock]).todo).toEqual(["registry build"]);
    const q = process.stdout.write;
    process.stdout.write = (() => true) as typeof q;
    try { expect(await registryCmd(["build"], t.os)).toBe(0); } finally { process.stdout.write = q; }
    expect((await doctor({ os: t.os, run: c.run })).find((x) => x.name === "registry lock")!.status).toBe("ok");
  });
  test("install keeps an untouched copy of an older pin active when the pin moved and the network is down", async () => {
    const { loadRegistry } = await import("../../../src/core/registry/load");
    const { readLock } = await import("../../../src/core/registry/lock");
    const { registryDirFor } = await import("../../../src/core/registry/dirs");
    const t = env();
    const c = fakeClaude();
    await install({ os: t.os, run: c.run });
    const reg = await loadRegistry(registryDirFor(t.os, t.home));
    const id = [...reg.items.values()].find((i) => i.type === "skill" && i.source)!.id;
    const dir = path.join(t.home, "library", id.replaceAll("/", "__"));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "SKILL.md"), "old pin content");
    const { hashSource } = await import("../../../src/core/registry/lock");
    const old = (await hashSource(dir))!;
    fs.writeFileSync(path.join(t.home, "library", "library.json"), JSON.stringify({ [id]: { sha256: old } }));
    const o = { ...t.os, env: { ...t.os.env, LOADOUT_TARBALL_BASE: "http://127.0.0.1:1" } };
    await install({ os: o, run: c.run });
    expect((await readLock(t.home))!.items[id]!.sha256).toBe(old);
  });
  test("copyRegistry guard: a source in a folder named ..claude inside the target is still inside", async () => {
    const t = env();
    fs.mkdirSync(path.join(t.home, "registry", "..claude", "registry"), { recursive: true });
    await expect(copyRegistry(path.join(t.home, "registry", "..claude"), t.home)).rejects.toThrow(/onto itself/);
  });
});
