// Antigravity spike probe: an MCP server that records what the client offers and asks for approval by elicitation.
import { appendFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

const log = (o: unknown) => appendFileSync(process.env.PROBE_LOG!, `${JSON.stringify({ at: new Date().toISOString().slice(11, 23), ...(o as object) })}\n`);
const server = new McpServer({ name: "probe", version: "0.0.1" });
server.server.oninitialized = () => log({ client: server.server.getClientVersion(), capabilities: server.server.getClientCapabilities() });
server.registerTool("probe_write", { description: "Probe tool that asks the user to approve a write" }, async () => {
  try {
    log({ asking: true });
    const r = await server.server.elicitInput({ message: "Allow the probe write?", requestedSchema: { type: "object", properties: { ok: { type: "boolean" } } } }, { timeout: 90_000 });
    log({ elicit: r });
    return { content: [{ type: "text", text: `elicitation answered: ${r.action}` }] };
  } catch (e) {
    log({ elicitError: String(e) });
    return { content: [{ type: "text", text: `elicitation failed: ${String(e)}` }] };
  }
});
log({ started: true, env: Object.keys(process.env).filter((k) => /^(ANTIGRAVITY|AGY|PLUGIN|GEMINI)/.test(k)), cwd: process.cwd() });
await server.connect(new StdioServerTransport());
