import { manifestFile } from "../../src/core/install/install";
import { afterAll, beforeAll, expect, test } from "bun:test";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { LOADOUT_ENTRY, compile } from "../../scripts/build";

const TOKEN = "f".repeat(32);
const SID = "sess-INTEG001";
const TDD = "obra/superpowers/test-driven-development";
let tmp: string;
let bin: string;

beforeAll(async () => {
  tmp = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "loadout-gw-")));
  bin = join(tmp, "loadout" + (process.platform === "win32" ? ".exe" : ""));
  await compile(LOADOUT_ENTRY, bin);
}, 60000);
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })); // Windows keeps files locked for a moment after a process exits

function sandbox() {
  const d = fs.mkdtempSync(join(tmp, "s-"));
  const home = join(d, "home");
  const claude = join(d, "claude");
  fs.cpSync("test/fixtures/library", join(home, "library"), { recursive: true });
  fs.cpSync("registry", join(home, "registry"), { recursive: true });
  fs.writeFileSync(join(home, "config.json"), JSON.stringify({ hook_token: TOKEN }));
  fs.writeFileSync(join(home, "config.yaml"), "routing:\n  default: auto\n"); // these tests exercise routing (DOGFOOD #57)
  return { home, claude };
}

async function connect(home: string, claude: string, extra: Record<string, string> = {}) {
  const transport = new StdioClientTransport({
    command: bin, args: ["gateway"], stderr: "pipe",
    env: { ...(process.env as Record<string, string>), LOADOUT_HOME: home, CLAUDE_CONFIG_DIR: claude, ...extra },
  });
  const client = new Client({ name: "t", version: "0" });
  await client.connect(transport);
  const call = async (name: string, args: Record<string, unknown>) => {
    const r: any = await client.callTool({ name, arguments: args });
    return JSON.parse(r.content[0].text);
  };
  return { client, call, transport };
}

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

async function waitGone(p: string) {
  for (let i = 0; i < 50 && fs.existsSync(p); i++) await Bun.sleep(100);
  return !fs.existsSync(p);
}

test("full loop over stdio: route, scout, submit, summary, release on stdin close", async () => {
  const { home, claude } = sandbox();
  const { client, call } = await connect(home, claude);
  const tools = (await client.listTools()).tools;
  expect(tools.find((t) => t.name === "loadout_route")?._meta).toEqual({ "anthropic/alwaysLoad": true });
  const names = tools.map((t) => t.name).sort();
  expect(names).toEqual(["_hook_post_tool", "_hook_post_tool_failure", "_hook_pre_tool", "_hook_prompt", "_hook_stop", "_hook_subagent_start", "_hook_subagent_stop", "loadout_activate", "loadout_call", "loadout_card", "loadout_checkpoint", "loadout_deactivate", "loadout_describe", "loadout_find", "loadout_next", "loadout_pause", "loadout_phase_result", "loadout_plan_submit", "loadout_request", "loadout_resume", "loadout_route", "loadout_run_decide", "loadout_scout_context", "loadout_status", "loadout_why"]);
  expect(fs.existsSync(join(claude, "skills"))).toBe(true);

  expect(await call("_hook_prompt", { hook_token: "bad", session_id: SID, prompt: "Add a pytest test with tdd for slugify" })).toEqual({});
  const p = await call("_hook_prompt", { hook_token: TOKEN, session_id: SID, prompt: "Add a pytest test with tdd for the slugify function in utils.py" });
  const rq = /request_id=(rq_\w{10})/.exec(p.hookSpecificOutput.additionalContext)![1];
  const ctx = await call("loadout_scout_context", { request_id: rq });
  expect(ctx.index.length).toBeGreaterThan(0);
  const plan = { tier: "small", phases: [{ key: "p1", kind: "task", goal: "add test", size: "S", items: [TDD], depends_on: [] }], risk: [], reasons: { [TDD]: "tests first" }, confidence: 0.9 };
  const r = await call("loadout_plan_submit", { request_id: rq, plan });
  const link = r.applied.skills[0].path;
  expect(fs.existsSync(link)).toBe(true);
  const post = await call("_hook_post_tool", {
    hook_token: TOKEN, session_id: SID, tool_name: "Agent", tool_use_id: "tu1",
    tool_input: { subagent_type: "loadout-scout", prompt: `request_id=${rq}` }, tool_response: { status: "completed", content: [] },
  });
  expect(post.hookSpecificOutput.additionalContext).toContain(r.plan_id);

  await client.close();
  expect(await waitGone(link)).toBe(true);
}, 30000);

// Claude Code stops stdio servers with SIGINT then SIGTERM and never closes their stdin (e2e slice 1).
test.skipIf(process.platform === "win32")("release on SIGINT with stdin still open", async () => {
  const { home, claude } = sandbox();
  const { call, transport } = await connect(home, claude);
  const p = await call("_hook_prompt", { hook_token: TOKEN, session_id: SID, prompt: "Add a pytest test with tdd for the slugify function in utils.py" });
  const rq = /request_id=(rq_\w{10})/.exec(p.hookSpecificOutput.additionalContext)![1];
  const r = await call("loadout_plan_submit", { request_id: rq, plan: { tier: "small", phases: [{ key: "p1", kind: "task", goal: "g", size: "S", items: [TDD], depends_on: [] }], risk: [], reasons: {}, confidence: 0.9 } });
  const link = r.applied.skills[0].path;
  expect(fs.existsSync(link)).toBe(true);
  process.kill(transport.pid!, "SIGINT");
  expect(await waitGone(link)).toBe(true);
}, 30000);

test.skipIf(process.platform === "win32")("release on SIGTERM with stdin still open", async () => {
  const { home, claude } = sandbox();
  const { call, transport } = await connect(home, claude);
  const p = await call("_hook_prompt", { hook_token: TOKEN, session_id: SID, prompt: "Add a pytest test with tdd for the slugify function in utils.py" });
  const rq = /request_id=(rq_\w{10})/.exec(p.hookSpecificOutput.additionalContext)![1];
  const r = await call("loadout_plan_submit", { request_id: rq, plan: { tier: "small", phases: [{ key: "p1", kind: "task", goal: "g", size: "S", items: [TDD], depends_on: [] }], risk: [], reasons: {}, confidence: 0.9 } });
  const link = r.applied.skills[0].path;
  expect(fs.existsSync(link)).toBe(true);
  const pid = transport.pid!;
  process.kill(pid, "SIGTERM");
  expect(await waitGone(link)).toBe(true);
  for (let i = 0; i < 50 && alive(pid); i++) await Bun.sleep(100);
  expect(alive(pid)).toBe(false);
}, 30000);

test("degraded mode: init failure keeps the server up and fails open", async () => {
  const { home, claude } = sandbox();
  const { client, call } = await connect(home, claude, { LOADOUT_LEXICON_FILE: join(home, "nope.yaml") });
  const tools = (await client.listTools()).tools;
  expect(tools.find((t) => t.name === "loadout_route")?._meta).toEqual({ "anthropic/alwaysLoad": true });
  const names = tools.map((t) => t.name).sort();
  expect(names).toContain("_hook_prompt");
  expect(await call("_hook_prompt", { hook_token: TOKEN, session_id: SID, prompt: "Add a pytest test with tdd for slugify" })).toEqual({});
  expect(await call("_hook_pre_tool", { hook_token: TOKEN, session_id: SID, tool_name: "Bash" })).toEqual({});
  expect((await call("loadout_scout_context", { request_id: "rq_x" })).error.code).toBe("LO-900");
  const pl = await call("loadout_plan_submit", { request_id: "rq_x", plan: {} });
  expect(pl.error.code).toBe("LO-900");
  expect(pl.error.message).toStartWith("gateway degraded: ");
  const st = await call("loadout_status", {});
  expect(st.degraded).toBe(true);
  expect(typeof st.reason).toBe("string");
  await client.close();
}, 30000);

test("async_launched path and _hook_prompt p95 <= 20 ms", async () => {
  const { home, claude } = sandbox();
  const { client, call } = await connect(home, claude);
  const p = await call("_hook_prompt", { hook_token: TOKEN, session_id: SID, prompt: "Add a pytest test with tdd for the slugify function in utils.py" });
  const rq = /request_id=(rq_\w{10})/.exec(p.hookSpecificOutput.additionalContext)![1];
  const scout = { hook_token: TOKEN, session_id: SID, tool_name: "Agent", tool_use_id: "tu1", tool_input: { subagent_type: "loadout-scout" } };
  expect(await call("_hook_post_tool", { ...scout, tool_response: { isAsync: true, status: "async_launched" } })).toEqual({});
  const r = await call("loadout_plan_submit", { request_id: rq, plan: { tier: "small", phases: [{ key: "p1", kind: "task", goal: "g", size: "S", items: [TDD], depends_on: [] }], risk: [], reasons: {}, confidence: 0.9 } });
  const n = await call("_hook_prompt", { hook_token: TOKEN, session_id: SID, prompt: "<task-notification>done</task-notification>" });
  expect(n.hookSpecificOutput.additionalContext).toContain(r.plan_id);

  const ms: number[] = [];
  for (let i = -20; i < 200; i++) { // the first 20 warm up the JIT and are not measured (DOGFOOD #59)
    const t0 = performance.now();
    await call("_hook_prompt", { hook_token: TOKEN, session_id: SID, prompt: i % 2 ? "thanks" : `Refactor the parser module number ${i} and add pytest coverage for it` });
    if (i >= 0) ms.push(performance.now() - t0);
  }
  ms.sort((a, b) => a - b);
  const p95 = ms[Math.floor(ms.length * 0.95)]!;
  // the product budget is 50 ms (NFR-1); shared CI runners missed 20 ms twice with no code change (DOGFOOD #59), so 20 ms guards local runs only
  expect(p95).toBeLessThanOrEqual(process.platform === "win32" ? 100 : process.env.CI ? 50 : 20);
  await client.close();
  expect(await waitGone(r.applied.skills[0].path)).toBe(true);
}, 30000);

test("gateway start drops links held by dead pids", async () => {
  const { home, claude } = sandbox();
  const name = "lo-obra-superpowers-test-driven-development";
  fs.mkdirSync(join(claude, "skills"), { recursive: true });
  const target = join(home, "library", "obra__superpowers__test-driven-development");
  fs.symlinkSync(target, join(claude, "skills", name), "junction");
  fs.mkdirSync(join(home, "state"), { recursive: true });
  fs.writeFileSync(join(home, "state", "links.json"), JSON.stringify({
    schema_version: 1, links: { [name]: { id: TDD, target, method: "symlink", refs: [{ session_id: "old", pid: 2 ** 22 + 7 }], created_at: "x" } },
  }));
  const { client } = await connect(home, claude);
  expect(await waitGone(join(claude, "skills", name))).toBe(true);
  await client.close();
}, 30000);

test("cli: version and usage", async () => {
  const v = Bun.spawnSync([bin, "version"]);
  expect(v.exitCode).toBe(0);
  expect(v.stdout.toString()).toMatch(/^loadout /);
  expect(Bun.spawnSync([bin, "nope"]).exitCode).toBe(2);
});

// SIMPLIFY §11 backstop: if the hooks are gone nothing else runs, so the gateway says it on connect and on loadout_status.
test("a broken hook set is named in the server instructions and on loadout_status", async () => {
  const { home, claude } = sandbox();
  fs.mkdirSync(join(home, "state"), { recursive: true });
  fs.writeFileSync(manifestFile(home), JSON.stringify({ schema_version: 1, installed_at: "2026-12-01", changes: [] }));
  const { client, call } = await connect(home, claude);
  const line = client.getInstructions()!;
  expect(line).toStartWith("[loadout] Broken: hooks missing.");
  expect(line).not.toContain("\n");
  expect((await call("loadout_status", {})).needs_repair).toBe(line);
  await client.close();
}, 30000);
