import { afterEach, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { agyGateway } from "../../../src/gateway/agy";
import { preToolUse } from "../../../src/core/agy/hook";
import { readAgyState, writeAgyState } from "../../../src/core/agy/state";
import { setAgyOff, setOff } from "../../../src/core/controls";
import { realOs } from "../../../src/platform/paths";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const FAKE = path.resolve("test/fixtures/mcp-fake.ts");

function world() {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "agyg-")));
  dirs.push(d);
  const home = path.join(d, "home"), project = path.join(d, "project"), items = path.join(d, "items");
  for (const x of [home, project, items]) fs.mkdirSync(x, { recursive: true });
  fs.writeFileSync(path.join(items, "fake.yaml"), JSON.stringify({ id: "test/fake", type: "mcp", name: "Fake", summary: "A fake server", trust: "vetted", tier: "dormant", activation: { mcp: { command: process.execPath, args: ["run", FAKE], risk: "write" } } }));
  const env = { ...process.env, LOADOUT_HOME: home, LOADOUT_REGISTRY_DIR: items };
  // MCP servers are used only once the Antigravity ticks were chosen.
  fs.mkdirSync(path.join(home, "state"));
  fs.writeFileSync(path.join(home, "state", "controls.json"), JSON.stringify({ agyOff: [] }));
  return { home, project, env, os: { ...realOs(), env, cwd: project } };
}
const text = (r: any) => r.content[0].text as string;

test("only servers this project's last route switched on can be used; read-only tools are recorded for the hook", async () => {
  const w = world();
  const gw = agyGateway(w.os);
  try {
    expect(await gw.call(w.project, { server: "test/fake", tool: "echo", arguments: { text: "A" } })).toMatchObject({ error: { code: "LO-301" } });
    await writeAgyState(w.home, w.project, { mcp: ["test/fake"] });
    const found = (await gw.find(w.project, { query: "echo" })) as any;
    expect(found.results.map((r: any) => [r.server, r.tool, r.risk])).toEqual([["test/fake", "echo", "read"]]);
    expect((await readAgyState(w.home, w.project))?.readOnly?.["test/fake"]).toContain("echo");
    expect((await readAgyState(w.home, w.project))?.readOnly?.["test/fake"]).not.toContain("write_thing");
    expect(((await gw.describe(w.project, { server: "test/fake", tool: "echo" })) as any).inputSchema.properties.text).toBeDefined();
    expect(text(await gw.call(w.project, { server: "test/fake", tool: "echo", arguments: { text: "HeY" } }))).toBe("hey");
    expect(await gw.call(w.project, { server: "test/fake", tool: "nope" })).toMatchObject({ error: { code: "LO-301" } });
  } finally {
    await gw.close();
  }
}, 30_000);

test("the MCP server takes the project from the client's roots", async () => {
  const w = world();
  await writeAgyState(w.home, w.project, { mcp: ["test/fake"] });
  const client = new Client({ name: "t", version: "1" }, { capabilities: { roots: {} } });
  client.setRequestHandler(ListRootsRequestSchema, async () => ({ roots: [{ uri: pathToFileURL(w.project).href }] }));
  // started from another folder, as Antigravity starts it from the plugin folder
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ["run", path.resolve("src/cli/main.ts"), "gateway", "--agent", "antigravity"], env: w.env as Record<string, string>, cwd: w.home }));
  try {
    expect((await client.listTools()).tools.map((t) => t.name).sort()).toEqual(["loadout_call", "loadout_describe", "loadout_find"]);
    expect(text(await client.callTool({ name: "loadout_call", arguments: { server: "test/fake", tool: "echo", arguments: { text: "Q" } } }))).toBe("q");
  } finally {
    await client.close();
  }
}, 30_000);

test("a write runs only after the approval hook ran for it; switching off or unticking revokes the server", async () => {
  const w = world();
  const gw = agyGateway(w.os);
  const write = () => gw.call(w.project, { server: "test/fake", tool: "write_thing", arguments: { name: "x" } });
  const hook = () => preToolUse({ workspacePaths: [w.project], toolCall: { name: "call_mcp_tool", args: { ServerName: "loadout_loadout", ToolName: "loadout_call", Arguments: { server: "test/fake", tool: "write_thing" } } } }, w.os);
  try {
    await writeAgyState(w.home, w.project, { mcp: ["test/fake"] });
    expect(await write()).toMatchObject({ error: { code: "LO-304" } });
    // A stale record that calls a writing tool read-only gets it refused, not run.
    await writeAgyState(w.home, w.project, { readOnly: { "test/fake": ["write_thing"] } });
    expect(await hook()).toEqual({ decision: "allow" });
    expect(await write()).toMatchObject({ error: { code: "LO-304" } });
    expect(await hook()).toMatchObject({ decision: "force_ask" });
    expect(text(await write())).toBe("wrote x");
    expect(await write()).toMatchObject({ error: { code: "LO-304" } }); // one approval, one call
    await setAgyOff(w.home, ["test/fake"]);
    expect(await gw.call(w.project, { server: "test/fake", tool: "echo", arguments: { text: "a" } })).toMatchObject({ error: { code: "LO-301" } });
    await setAgyOff(w.home, []);
    await setOff(w.home, null, true);
    expect(await gw.call(w.project, { server: "test/fake", tool: "echo", arguments: { text: "a" } })).toMatchObject({ error: { code: "LO-301" } });
  } finally {
    await gw.close();
  }
}, 30_000);

test("D2: a community server's readOnlyHint is ignored: its tools take the server's risk and none is recorded read-only", async () => {
  const w = world();
  const f = path.join(w.env.LOADOUT_REGISTRY_DIR, "fake.yaml");
  fs.writeFileSync(f, fs.readFileSync(f, "utf8").replace('"trust":"vetted"', '"trust":"community"'));
  fs.writeFileSync(path.join(w.home, "state", "controls.json"), JSON.stringify({ agyOff: [], trusted: ["test/fake"] }));
  const gw = agyGateway(w.os);
  try {
    await writeAgyState(w.home, w.project, { mcp: ["test/fake"] });
    const found = (await gw.find(w.project, { query: "echo" })) as any;
    expect(found.results.map((r: any) => [r.tool, r.risk])).toEqual([["echo", "write"]]);
    expect((await readAgyState(w.home, w.project))?.readOnly?.["test/fake"]).toEqual([]);
    expect(await gw.call(w.project, { server: "test/fake", tool: "echo", arguments: { text: "a" } })).toMatchObject({ error: { code: "LO-304" } });
  } finally {
    await gw.close();
  }
}, 30_000);

test("recording read-only tools merges into fresh state, not the snapshot read before the slow start", async () => {
  const w = world();
  const gw = agyGateway(w.os);
  try {
    await writeAgyState(w.home, w.project, { mcp: ["test/fake"] });
    const f = gw.find(w.project, { query: "echo" });
    await Bun.sleep(30);
    await writeAgyState(w.home, w.project, { readOnly: { "other/srv": ["keep"] } });
    await f;
    const ro = (await readAgyState(w.home, w.project))?.readOnly;
    expect(ro?.["other/srv"]).toEqual(["keep"]);
    expect(ro?.["test/fake"]).toContain("echo");
  } finally {
    await gw.close();
  }
}, 30_000);
