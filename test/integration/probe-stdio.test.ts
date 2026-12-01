import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";
import { ENTRY, compile } from "../../scripts/build";
import { killTree, runToEnd, startProcess } from "../../src/platform/spawn";
import { HOOK_TOOLS } from "../spikes/probe/mcp";

let tmp: string;
let bin: string;

beforeAll(async () => {
  tmp = await mkdtemp(join(tmpdir(), "loadout-probe-stdio-"));
  bin = join(tmp, "probe" + (process.platform === "win32" ? ".exe" : ""));
  await compile(ENTRY, bin);
}, 60000);
afterAll(() => rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })); // Windows keeps the probe binary locked for a moment after it exits

test("binary-safe MCP stdio round trip", async () => {
  const dir = await mkdtemp(join(tmp, "m-"));
  const c = startProcess(bin, ["mcp", "--dir", dir]);
  const exited = new Promise<number | null>((r) => c.on("close", (code) => r(code)));
  const lines: string[] = [];
  const byId = new Map<number, any>();
  let wake = () => {};
  createInterface({ input: c.stdout! }).on("line", (l) => {
    lines.push(l);
    const m = JSON.parse(l);
    if (typeof m.id === "number") byId.set(m.id, m);
    wake();
  });

  const text1 = "héllo ✓ 日本";
  const big = "ü✓".repeat(1024 * 1024 / 5); // ~1 MiB of UTF-8 (5 bytes per pair)
  const send = (o: unknown, eol = "\n") => c.stdin!.write(JSON.stringify(o) + eol);
  send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "t", version: "0" } } });
  send({ jsonrpc: "2.0", method: "notifications/initialized" });
  send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "echo", arguments: { text: text1 } } }, "\r\n");
  send({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "echo", arguments: { text: big } } });

  const deadline = Date.now() + 15000;
  while (![1, 2, 3, 4].every((i) => byId.has(i))) {
    if (Date.now() > deadline) {
      await killTree(c.pid!);
      throw new Error(`ids 1-4 not all answered in 15 s; got ${[...byId.keys()]}`);
    }
    await new Promise<void>((r) => { wake = r; setTimeout(r, 200); });
  }
  expect(byId.get(2).result.tools.map((t: any) => t.name)).toContain("echo");
  expect(byId.get(3).result.content[0].text).toBe(text1);
  expect(byId.get(4).result.content[0].text).toBe(big);
  for (const l of lines) expect(JSON.parse(l).jsonrpc).toBe("2.0");

  c.stdin!.end();
  const code = await Promise.race([exited, new Promise<string>((r) => setTimeout(() => r("timeout"), 3000))]);
  if (code === "timeout") await killTree(c.pid!);
  expect(code).toBe(0);

  const recs = (await readFile(join(dir, "mcp-calls.jsonl"), "utf8")).trim().split("\n").map((l) => JSON.parse(l));
  const by = (m: string) => recs.filter((r) => r.method === m);
  expect(by("initialize")).toHaveLength(1);
  expect(by("notifications/initialized")[0].durationMs).toBeNull();
  expect(by("tools/list")).toHaveLength(1);
  const calls = by("tools/call");
  expect(calls).toHaveLength(2);
  for (const r of calls) expect(typeof r.durationMs).toBe("number");
}, 30000);

test("hook targets, dummy tools, redacted env record", async () => {
  const dir = await mkdtemp(join(tmp, "h-"));
  await writeFile(join(dir, "hook-out.UserPromptSubmit.json"), '{"decision":"block","reason":"x"}');
  const c = startProcess(bin, ["mcp", "--dir", dir, "--tools", "100", "--env-allow", "CLAUDE,LO3"], {
    env: { CLAUDE_X: "1", CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-zzz", LO3_Y: "y" },
  });
  const exited = new Promise<number | null>((r) => c.on("close", (code) => r(code)));
  const byId = new Map<number, any>();
  let wake = () => {};
  createInterface({ input: c.stdout! }).on("line", (l) => {
    const m = JSON.parse(l);
    if (typeof m.id === "number") byId.set(m.id, m);
    wake();
  });
  const send = (o: unknown) => c.stdin!.write(JSON.stringify(o) + "\n");
  const args = { s: "t", n: 5, b: true, nested: { x: "y" }, arr: ["z"] };
  send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "t", version: "0" } } });
  send({ jsonrpc: "2.0", method: "notifications/initialized" });
  send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "_hook_prompt", arguments: args } });
  send({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "_hook_stop", arguments: {} } });
  const deadline = Date.now() + 15000;
  while (![1, 2, 3, 4].every((i) => byId.has(i))) {
    if (Date.now() > deadline) {
      await killTree(c.pid!);
      throw new Error(`not all answered; got ${[...byId.keys()]}`);
    }
    await new Promise<void>((r) => { wake = r; setTimeout(r, 200); });
  }
  const names: string[] = byId.get(2).result.tools.map((t: any) => t.name);
  expect(names).toHaveLength(108);
  for (const n of Object.values(HOOK_TOOLS)) expect(names).toContain(n);
  expect(names).toContain("probe_note_0");
  expect(names).toContain("probe_note_99");
  expect(byId.get(3).result.content[0].text).toBe('{"decision":"block","reason":"x"}');
  expect(byId.get(4).result.content[0].text).toBe("{}");

  c.stdin!.end();
  const code = await Promise.race([exited, new Promise<string>((r) => setTimeout(() => r("timeout"), 3000))]);
  if (code === "timeout") await killTree(c.pid!);
  expect(code).toBe(0);

  const raw = await readFile(join(dir, "mcp-calls.jsonl"), "utf8");
  expect(raw).not.toContain("sk-ant-zzz");
  const recs = raw.trim().split("\n").map((l) => JSON.parse(l));
  const envRecs = recs.filter((r) => r.method === "env");
  expect(envRecs).toHaveLength(1);
  expect(envRecs[0].env.CLAUDE_X).toBe("1");
  expect(envRecs[0].env.LO3_Y).toBe("y");
  expect(envRecs[0].env.CLAUDE_CODE_OAUTH_TOKEN).toBe("<redacted>");
  const call = recs.find((r) => r.method === "tools/call" && r.params.name === "_hook_prompt");
  expect(call.params.arguments).toEqual(args);
  expect(typeof call.params.arguments.n).toBe("number");
  expect(typeof call.params.arguments.b).toBe("boolean");
}, 30000);

test("command hook prints hook-out file or nothing", async () => {
  const dir = await mkdtemp(join(tmp, "c-"));
  const a = ["hook", "UserPromptSubmit", "--dir", dir, "--env-allow", "CLAUDE"];
  const none = await runToEnd(bin, a, { input: "{}" });
  expect(none.code).toBe(0);
  expect(none.stdout).toBe("");
  await writeFile(join(dir, "hook-out.UserPromptSubmit.json"), '{"decision":"block"}');
  const some = await runToEnd(bin, a, { input: "{}" });
  expect(some.code).toBe(0);
  expect(some.stdout).toBe('{"decision":"block"}');
  const rec = JSON.parse((await readFile(join(dir, "hooks.jsonl"), "utf8")).trim().split("\n")[0]);
  expect(rec.env).toBeDefined();
}, 30000);
