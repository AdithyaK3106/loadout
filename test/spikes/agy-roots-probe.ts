// Antigravity spike probe: which workspace does an MCP server learn?
import { appendFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

const server = new McpServer({ name: "roots", version: "0.0.1" });
server.server.oninitialized = async () => {
  const roots = await server.server.listRoots().catch((e) => String(e));
  appendFileSync(process.env.PROBE_LOG!, `${JSON.stringify({ roots, cwd: process.cwd() })}\n`);
};
server.registerTool("ping", { description: "ping" }, async () => ({ content: [{ type: "text", text: "pong" }] }));
await server.connect(new StdioServerTransport());
