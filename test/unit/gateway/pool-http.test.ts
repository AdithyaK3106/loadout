import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Gateway } from "../../../src/gateway/handlers";
import { realOs } from "../../../src/platform/paths";
import { afterAll, expect, test } from "bun:test";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { httpHeaders, mcpOf, proxyable } from "../../../src/core/mcp";
import { Pool } from "../../../src/gateway/downstream/pool";

const KEY = "sekrit-value-123";
// A stateless streamable-HTTP MCP server that wants a header; /echo answers 401 repeating the header back.
const web = createServer(async (req, res) => {
  if (req.url === "/moved") return void res.writeHead(307, { location: "/mcp" }).end();
  if (req.headers["x-api-key"] !== KEY || req.url === "/echo") return void res.writeHead(401).end(`bad key ${req.headers["x-api-key"]}`);
  const mcp = new Server({ name: "fake-http", version: "0" }, { capabilities: { tools: {} } });
  mcp.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: "ping", inputSchema: { type: "object" } }] }));
  mcp.setRequestHandler(CallToolRequestSchema, async () => ({ content: [{ type: "text", text: "pong" }] }));
  const t = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  await mcp.connect(t);
  await t.handleRequest(req, res);
});
await new Promise<void>((r) => web.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${(web.address() as AddressInfo).port}`;
const pool = new Pool({ startTimeoutMs: 5000 });
afterAll(async () => { await pool.stopAll(); web.closeAllConnections(); web.close(); });

const spec = (path: string, key = KEY) => ({ url: `${base}${path}`, headers: { "x-api-key": key }, args: [], env: {}, risk: "read" as const });

test("an HTTP server is listed and called with its headers", async () => {
  expect((await pool.tools("a/http", spec("/mcp"))).map((t) => t.name)).toEqual(["ping"]);
  expect(await pool.call("a/http", spec("/mcp"), "ping", {})).toMatchObject({ content: [{ text: "pong" }] });
});

test("redirects are not followed, and a secret the server echoes back is cut from the error", async () => {
  await expect(pool.tools("a/moved", spec("/moved"))).rejects.toThrow("did not start");
  const e = await pool.tools("a/echo", spec("/echo")).catch((x: Error) => x.message);
  expect(e).toContain("did not start");
  expect(e).not.toContain(KEY);
});

const item = (mcp: object) => mcpOf({ type: "mcp", activation: { mcp } } as never);

test("registry: an http server needs an https url (or localhost); headers take declared secrets only", () => {
  expect(proxyable(item({ transport: "http", url: "https://example.com/mcp" }))).toBe(true);
  expect(proxyable(item({ transport: "http", url: "http://127.0.0.1:9/mcp" }))).toBe(true);
  expect(item({ transport: "http", url: "http://example.com/mcp" })).toBeUndefined();
  expect(item({ transport: "http", url: "https://user:pw@example.com/mcp" })).toBeUndefined();
  expect(proxyable(item({ transport: "http" }))).toBe(false);
  expect(proxyable(item({ transport: "http", url: "https://example.com", delivery: "native" }))).toBe(false);
  const headers = { Authorization: "Bearer ${TOKEN}", "x-other": "${HOME}" };
  expect(httpHeaders(headers, { TOKEN: "abc" })).toEqual({ Authorization: "Bearer abc", "x-other": "${HOME}" });
});

test("through the gateway: the stored secret fills the header and the tool answers", async () => {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "gwhttp-")));
  const home = path.join(d, "home");
  const reg = path.join(d, "reg");
  fs.cpSync("registry/items", reg, { recursive: true });
  fs.writeFileSync(path.join(reg, "web.yaml"), `id: acme/web\ntype: mcp\nname: web\nsummary: fake web tools\naliases: [web]\ntags: [fake]\nstacks: [any]\nphases: [code]\ntriggers: []\ntrust: vetted\ntier: dormant\nactivation:\n  mcp:\n    transport: http\n    url: ${base}/mcp\n    headers: { x-api-key: "\${WEB_KEY}" }\n    secrets: [WEB_KEY]\n`);
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ hook_token: "t".repeat(32) }));
  fs.writeFileSync(path.join(home, "config.yaml"), "routing:\n  default: auto\n");
  const o = { ...realOs(), env: { ...process.env, LOADOUT_HOME: home, CLAUDE_CONFIG_DIR: path.join(d, "claude") }, cwd: d };
  const gw = await Gateway.create({ os: o, registryDir: reg, lexiconFile: "registry/lexicon.yaml", semantic: async () => ({ ok: true, reason: "" }), hasSecret: async () => true, getSecret: async () => KEY });
  try {
    const out: any = await gw.hookPrompt({ hook_token: "t".repeat(32), session_id: "sess-HTTP0001", prompt: "Add a pytest test for the slugify function", cwd: d });
    const request_id = /request_id=(rq_\w{10})/.exec(out.hookSpecificOutput.additionalContext)![1]!;
    await gw.planSubmit({ request_id, plan: { tier: "small", phases: [{ key: "p1", kind: "task", goal: "g", size: "S", items: ["acme/web"], depends_on: [] }], risk: [], reasons: {}, confidence: 0.9 } });
    expect(await gw.call({ server: "acme/web", tool: "ping", arguments: {} })).toMatchObject({ content: [{ text: "pong" }] });
  } finally {
    await gw.release();
    fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, 30_000);
