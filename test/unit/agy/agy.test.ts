import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { preInvocation, preToolUse } from "../../../src/core/agy/hook";
import { hookCommand, installAgy, pluginDir, uninstallAgy } from "../../../src/core/agy/install";
import { routeAgy } from "../../../src/core/agy/route";
import { readAgyState, writeAgyState } from "../../../src/core/agy/state";
import { readControls, setAgyOff } from "../../../src/core/controls";
import { type Os, realOs } from "../../../src/platform/paths";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const temp = () => (dirs.push(fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "agy-")))), dirs.at(-1)!);
const TDD = "obra/superpowers/test-driven-development";
const TS = "engineering/testing-strategy";

function world() {
  const d = temp();
  const home = path.join(d, "home"), gemini = path.join(d, "gemini"), project = path.join(d, "project");
  for (const x of [gemini, project]) fs.mkdirSync(x, { recursive: true });
  fs.cpSync("test/fixtures/library", path.join(home, "library"), { recursive: true });
  const o: Os = { ...realOs(), env: { ...process.env, LOADOUT_HOME: home, LOADOUT_GEMINI_DIR: gemini, LOADOUT_REGISTRY_DIR: path.resolve("registry/items"), LOADOUT_LEXICON_FILE: path.resolve("registry/lexicon.yaml") }, cwd: project };
  return { d, home, gemini, project, os: o };
}
const plan = (items: string[], confidence = 0.9) => ({ tier: "small", phases: [{ key: "p1", kind: "task", goal: "g", size: "S", items, depends_on: [] }], risk: [], reasons: Object.fromEntries(items.map((i) => [i, "fits"])), confidence });
const noScout = async () => { throw new Error("the scout must not run"); };

test("install writes one plugin folder whose hooks cannot block tools when loadout breaks; uninstall removes only ours", async () => {
  const w = world();
  await installAgy({ os: w.os, gateway: { command: "/opt/lo adout/loadout", args: ["gateway"] } });
  const dir = pluginDir(w.os);
  expect(dir).toBe(path.join(w.gemini, "config", "plugins", "loadout"));
  expect(fs.existsSync(path.join(dir, "skills", "load", "SKILL.md"))).toBe(true);
  const hooks = JSON.parse(fs.readFileSync(path.join(dir, "hooks.json"), "utf8")).loadout;
  expect(Object.keys(hooks).sort()).toEqual(["PreInvocation", "PreToolUse"]);
  expect(hooks.PreToolUse[0].matcher).toBe("call_mcp_tool");
  const mcp = JSON.parse(fs.readFileSync(path.join(dir, "mcp_config.json"), "utf8")).mcpServers.loadout;
  expect(mcp.args).toEqual(["gateway", "--agent", "antigravity"]);
  expect(mcp.env.LOADOUT_HOME).toBe(w.home);
  expect(fs.existsSync(path.join(w.home, "registry", "items"))).toBe(true);
  if (process.platform !== "win32") {
    // The binary above does not exist: the shell fallback must still give a harmless answer.
    const run = (c: string) => Bun.spawnSync(["sh", "-c", c], { stdin: Buffer.from("{}") });
    const pre = run(hooks.PreToolUse[0].hooks[0].command);
    expect([pre.exitCode, JSON.parse(pre.stdout.toString())]).toEqual([0, { decision: "allow" }]);
    const inv = run(hooks.PreInvocation[0].command);
    expect([inv.exitCode, JSON.parse(inv.stdout.toString())]).toEqual([0, {}]);
  }
  await installAgy({ os: w.os, gateway: { command: "/x/loadout", args: ["gateway"] } }); // again: no error
  expect(await uninstallAgy({ os: w.os })).toBe(true);
  expect(fs.existsSync(dir)).toBe(false);
  expect(await uninstallAgy({ os: w.os })).toBe(false);

  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "plugin.json"), '{"name":"loadout"}');
  await expect(installAgy({ os: w.os })).rejects.toThrow("not made by loadout");
  expect(await uninstallAgy({ os: w.os })).toBe(false);
  expect(fs.existsSync(path.join(dir, "plugin.json"))).toBe(true);
});

test("install refuses when Antigravity has never run here", async () => {
  const w = world();
  fs.rmSync(w.gemini, { recursive: true });
  await expect(installAgy({ os: w.os })).rejects.toThrow("Antigravity");
});

test("routing injects the picked skill's text and records it for this project", async () => {
  const w = world();
  let seen: any;
  const text = await routeAgy({ os: w.os, prompt: "add a failing test first", project: w.project, conversation: "c1", scout: async (c) => ((seen = c), { value: plan([TDD]), costUsd: 0 }) });
  expect(seen.request.prompt).toBe("add a failing test first");
  expect(seen.index.map((e: unknown[]) => e[0])).toContain(TDD);
  expect(text).toContain("[loadout]");
  expect(text).toContain(TDD.split("/").pop()!);
  const skill = fs.readFileSync(path.join(w.home, "library", TDD.replaceAll("/", "__"), "SKILL.md"), "utf8");
  expect(text).toContain(skill.trim().split("\n").at(-1)!);
  expect((await readAgyState(w.home, w.project))?.applied).toEqual([TDD]);
});

test("!raw, routing off and a low-confidence plan add nothing", async () => {
  const w = world();
  expect(await routeAgy({ os: w.os, prompt: "!raw fix the bug", project: w.project, conversation: "c", scout: noScout })).toBeUndefined();
  const low = await routeAgy({ os: w.os, prompt: "fix the bug", project: w.project, conversation: "c", scout: async () => ({ value: plan([TDD], 0.2), costUsd: 0 }) });
  expect(low).toContain("nothing");
  const { setOff } = await import("../../../src/core/controls");
  await setOff(w.home, w.project, true);
  expect(await routeAgy({ os: w.os, prompt: "fix the bug", project: w.project, conversation: "c", scout: noScout })).toBeUndefined();
});

test("a forced +id skips the scout; a failed scout falls back to keywords; unticked items are never offered", async () => {
  const w = world();
  expect(await routeAgy({ os: w.os, prompt: `plan the tests +${TS}`, project: w.project, conversation: "c", scout: noScout })).toContain("testing-strategy");
  const text = await routeAgy({ os: w.os, prompt: "tdd: write it test first", project: w.project, conversation: "c", scout: async () => ({ why: "timed out" }) });
  expect(text).toContain("test-driven-development");
  await setAgyOff(w.home, [TDD]);
  expect((await readControls(w.home)).agyOff).toEqual([TDD]);
  expect((await readControls(w.home)).catalogOff).toBeUndefined(); // Claude's ticks are separate
  let index: string[] = [];
  const after = await routeAgy({ os: w.os, prompt: "tdd: write it test first", project: w.project, conversation: "c", scout: async (c: any) => ((index = c.index.map((e: unknown[]) => e[0])), { value: plan([TDD]), costUsd: 0 }) });
  expect(index).not.toContain(TDD);
  expect(after).not.toContain("test-driven-development");
});

test("MCP servers are not offered until the Antigravity ticks were chosen", async () => {
  const w = world();
  const ids = async () => {
    let got: string[] = [];
    await routeAgy({ os: w.os, prompt: "look up the docs", project: w.project, conversation: "c", scout: async (c: any) => ((got = c.index.map((e: unknown[]) => `${e[1]}`)), { value: plan([]), costUsd: 0 }) });
    return got;
  };
  expect(await ids()).not.toContain("m");
});

test("the prompt hook acts only on a new turn that starts with /load, and never inside loadout's own scout", async () => {
  const w = world();
  const calls: string[] = [];
  const route = async (o: { prompt: string }) => (calls.push(o.prompt), "ctx");
  const input = (lastUserInput: string, invocationNum = 0) => ({ lastUserInput, invocationNum, conversationId: "c", workspacePaths: [w.project] });
  for (const i of [input("fix it"), input("/loader x"), input("/load fix it", 1), input("/load")]) expect(await preInvocation(i, w.os, route)).toEqual({});
  expect(await preInvocation(input("/load fix it"), w.os, route)).toEqual({ injectSteps: [{ systemMessage: { systemMessage: "ctx" } }] });
  expect(await preInvocation(input("/loadout:load fix\nboth"), w.os, route)).toHaveProperty("injectSteps");
  expect(calls).toEqual(["fix it", "fix\nboth"]);
  expect(await preInvocation(input("/load x"), { ...w.os, env: { ...w.os.env, LOADOUT_AGY_SCOUT: "1" } }, route)).toEqual({});
  expect(await preInvocation(input("/load x"), w.os, async () => { throw new Error("boom"); })).toEqual({});
});

test("only a write through loadout_call is put to the user; everything else keeps agy's own permissions", async () => {
  const w = world();
  const call = (server: string, tool: string, over: object = {}) => ({ workspacePaths: [w.project], toolCall: { name: "call_mcp_tool", args: { ServerName: "loadout_loadout", ToolName: "loadout_call", Arguments: { server, tool }, ...over } } });
  const SERENA = "oraios/serena", DOCS = "upstash/context7";
  expect(await preToolUse(call(DOCS, "query"), w.os)).toEqual({ decision: "allow" });
  expect(await preToolUse(call(SERENA, "replace_symbol"), w.os)).toMatchObject({ decision: "force_ask" });
  await writeAgyState(w.home, w.project, { readOnly: { [SERENA]: ["find_symbol"] } });
  expect(await preToolUse(call(SERENA, "find_symbol"), w.os)).toEqual({ decision: "allow" });
  expect(await preToolUse(call(SERENA, "replace_symbol", { ServerName: "other" }), w.os)).toEqual({ decision: "allow" });
  expect(await preToolUse({ toolCall: { name: "run_command", args: {} } }, w.os)).toEqual({ decision: "allow" });
});

test("a pin adds to the scout's picks instead of replacing the scout", async () => {
  const w = world();
  const { setPin } = await import("../../../src/core/controls");
  await setPin(w.home, TS, null, true);
  let asked = 0;
  await routeAgy({ os: w.os, prompt: "fix it", project: w.project, conversation: "c", scout: async () => (asked++, { value: plan([TDD]), costUsd: 0 }) });
  expect(asked).toBe(1);
  expect((await readAgyState(w.home, w.project))?.applied?.sort()).toEqual([TS, TDD].sort());
});

test("a loadout_call whose server cannot be told is put to the user", async () => {
  const w = world();
  const call = (Arguments: unknown) => ({ workspacePaths: [w.project], toolCall: { name: "call_mcp_tool", args: { ServerName: "loadout_loadout", ToolName: "loadout_call", Arguments } } });
  for (const a of [undefined, {}, { server: "no/such", tool: "t" }, "{broken"]) expect(await preToolUse(call(a), w.os)).toMatchObject({ decision: "force_ask" });
});

test("Windows hook commands do not start with a quote, which cmd /c would strip", () => {
  expect(hookCommand('"C:\\Program Files\\lo\\loadout.exe"', "pre-tool", "{}", "win32")).toBe('call "C:\\Program Files\\lo\\loadout.exe" hook agy pre-tool || echo {}');
  expect(hookCommand("/usr/bin/loadout", "pre-tool", "{}", "linux")).toBe("/usr/bin/loadout hook agy pre-tool || echo '{}'");
});

test("the Antigravity status line is opt in, never replaces a line of the user's, and is removed again", async () => {
  const w = world();
  const settings = path.join(w.gemini, "antigravity-cli", "settings.json");
  fs.mkdirSync(path.dirname(settings), { recursive: true });
  fs.writeFileSync(settings, JSON.stringify({ colorScheme: "x", statusLine: { type: "command", command: "mine" } }));
  const gateway = { command: "/x/loadout", args: ["gateway"] };
  await installAgy({ os: w.os, gateway });
  expect(JSON.parse(fs.readFileSync(settings, "utf8")).statusLine.command).toBe("mine"); // not asked for
  const lines: string[] = [];
  await installAgy({ os: w.os, gateway, statusline: true, log: (l) => lines.push(l) });
  expect(JSON.parse(fs.readFileSync(settings, "utf8")).statusLine.command).toBe("mine");
  expect(lines.join("\n")).toContain("kept your status line");
  fs.writeFileSync(settings, JSON.stringify({ colorScheme: "x" }));
  await installAgy({ os: w.os, gateway, statusline: true });
  const set = JSON.parse(fs.readFileSync(settings, "utf8"));
  expect(set.statusLine).toMatchObject({ type: "command", stack_with_default: true });
  expect(set.statusLine.command).toContain("statusline --agent antigravity");
  expect(set.colorScheme).toBe("x");
  await uninstallAgy({ os: w.os });
  expect(JSON.parse(fs.readFileSync(settings, "utf8"))).toEqual({ colorScheme: "x" });
});

test("the Antigravity status line says what the last /load added in this project", async () => {
  const w = world();
  const { agyStatusline } = await import("../../../src/core/agy/status");
  const input = JSON.stringify({ workspace: { project_dir: w.project } });
  expect(await agyStatusline(input, w.os, 1000)).toBe("lo idle");
  await writeAgyState(w.home, w.project, { applied: [TDD, "local/user/fake"], at: 1000 - 90_000 });
  expect(await agyStatusline(input, w.os, 1000)).toBe("lo test-driven-development · fake · 1m ago");
  expect(await agyStatusline("not json", w.os, 1000)).toBe("lo ?");
});

test("doctor checks the Antigravity plugin and names the command that fixes each problem", async () => {
  const w = world();
  const { doctorAgy } = await import("../../../src/core/agy/doctor");
  expect(await doctorAgy(w.os)).toEqual([]); // not installed: nothing to check
  await installAgy({ os: w.os, gateway: { command: process.execPath, args: ["gateway"] } });
  const ok = await doctorAgy(w.os);
  expect(ok.filter((c) => c.status === "fail")).toEqual([]);
  expect(ok.map((c) => c.name)).toContain("antigravity plugin");
  fs.writeFileSync(path.join(pluginDir(w.os), "hooks.json"), "{ nope");
  const bad = await doctorAgy(w.os);
  expect(bad.find((c) => c.name === "antigravity hooks")).toMatchObject({ status: "fail", fix: "run: loadout install --agent antigravity" });
  await installAgy({ os: w.os, gateway: { command: "/gone/loadout", args: ["gateway"] } });
  expect((await doctorAgy(w.os)).find((c) => c.name === "antigravity hooks")).toMatchObject({ status: "fail", detail: expect.stringContaining("/gone/loadout") });
});

test("a settings file that is not plain JSON is never overwritten by the status line", async () => {
  const w = world();
  const settings = path.join(w.gemini, "antigravity-cli", "settings.json");
  fs.mkdirSync(path.dirname(settings), { recursive: true });
  fs.writeFileSync(settings, '{ "a": 1, // comment\n}');
  await expect(installAgy({ os: w.os, gateway: { command: "/x/loadout", args: ["gateway"] }, statusline: true })).rejects.toThrow("not plain JSON");
  expect(fs.readFileSync(settings, "utf8")).toBe('{ "a": 1, // comment\n}');
});
