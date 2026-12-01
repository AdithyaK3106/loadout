// A tiny stdio MCP server for tests: echo (read-only), write_thing (mutating), slow, die.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const s = new McpServer({ name: "fake", version: "1.0.0" });
s.registerTool("echo", { description: "Echo the text back, lowercased", inputSchema: { text: z.string() }, annotations: { readOnlyHint: true } }, async ({ text }) => ({ content: [{ type: "text", text: text.toLowerCase() }] }));
s.registerTool("write_thing", { description: "Pretend to write something", inputSchema: { name: z.string() }, annotations: { readOnlyHint: false } }, async ({ name }) => ({ content: [{ type: "text", text: `wrote ${name}` }] }));
s.registerTool("slow", { description: "Wait a long time", inputSchema: {}, annotations: { readOnlyHint: true } }, async () => { await Bun.sleep(5000); return { content: [{ type: "text", text: "late" }] }; });
s.registerTool("die", { description: "Exit the server", inputSchema: {}, annotations: { readOnlyHint: true } }, async () => { process.exit(3); });
s.registerTool("env_secret", { description: "Report whether SECRET_X is set", inputSchema: {}, annotations: { readOnlyHint: true } }, async () => ({ content: [{ type: "text", text: `${process.env.SECRET_X ? "set" : "unset"} home:${process.env.HOME || process.env.USERPROFILE ? "yes" : "no"} path-leak:${process.env.LOADOUT_TEST_LEAK ?? "none"}` }] }));
await s.connect(new StdioServerTransport());
