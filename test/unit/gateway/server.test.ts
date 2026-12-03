import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const ENTRY = path.resolve(import.meta.dir, "../../../src/gateway/server.ts");
const dirs: string[] = [];
const clients: Client[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => {});
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
async function connect(version = "9.9.9-test") {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "srv-")));
  dirs.push(d);
  const env = { ...(process.env as Record<string, string>), LOADOUT_HOME: path.join(d, "home"), CLAUDE_CONFIG_DIR: path.join(d, "claude"), LOADOUT_CLAUDE_BIN: "/no/such/claude" };
  const client = new Client({ name: "t", version: "0" });
  clients.push(client);
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ["-e", `import(${JSON.stringify(ENTRY)}).then((m) => m.startGateway(undefined, ${JSON.stringify(version)}))`], stderr: "pipe", env }));
  return client;
}
const body = (r: any) => JSON.parse(r.content[0].text);

test("it serves the public tools and the hook targets under the server's name and version", async () => {
  const c = await connect();
  expect(c.getServerVersion()).toMatchObject({ name: "loadout", version: "9.9.9-test" });
  const names = (await c.listTools()).tools.map((t) => t.name);
  for (const n of ["loadout_status", "loadout_why", "loadout_find", "loadout_describe", "loadout_call", "loadout_activate", "loadout_deactivate", "loadout_request", "loadout_next", "loadout_pause", "loadout_resume", "loadout_checkpoint", "loadout_run_decide", "loadout_phase_result", "loadout_scout_context", "loadout_plan_submit", "_hook_prompt", "_hook_pre_tool", "_hook_post_tool", "_hook_post_tool_failure", "_hook_stop", "_hook_subagent_start", "_hook_subagent_stop"]) expect(names, n).toContain(n);
  const hook = (await c.listTools()).tools.find((t) => t.name === "_hook_prompt")!;
  expect(hook.description).toContain("Never call this tool");
}, 30_000);

test("a tool answer is JSON text; an error result sets isError", async () => {
  const c = await connect();
  const s: any = await c.callTool({ name: "loadout_status", arguments: {} });
  expect(s.isError).toBeUndefined();
  expect(typeof body(s)).toBe("object");
  const bad: any = await c.callTool({ name: "loadout_scout_context", arguments: { request_id: "nope" } });
  expect(bad.isError).toBe(true);
  expect(body(bad).error.code).toMatch(/^LO-/);
}, 30_000);

test("a hook call with a wrong token fails open: it answers and does not kill the server", async () => {
  const c = await connect();
  const r: any = await c.callTool({ name: "_hook_prompt", arguments: { hook_token: "wrong", session_id: "sess-SRV00001", prompt: "hi", cwd: os.tmpdir() } });
  expect(r.content[0].type).toBe("text");
  expect(body(await c.callTool({ name: "loadout_status", arguments: {} }))).toBeTruthy();
}, 30_000);

test("the process ends when stdin closes", async () => {
  const c = await connect();
  await c.close(); // closes stdin; close() itself waits for the child to go
  clients.splice(0);
}, 30_000);
