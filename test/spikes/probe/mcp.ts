import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { join } from "node:path";
import { z } from "zod";
import { appendLine } from "../../../src/platform/fsx";
import { consoleState, envDump, readHookOut } from "./hook";

export const HOOK_TOOLS = {
  UserPromptSubmit: "_hook_prompt",
  PreToolUse: "_hook_pre_tool",
  PostToolUse: "_hook_post_tool",
  PostToolUseFailure: "_hook_post_tool_failure",
  SubagentStart: "_hook_subagent_start",
  SubagentStop: "_hook_subagent_stop",
  Stop: "_hook_stop",
} as const;

export async function runMcp(dir: string, opts: { tools?: number; envAllow?: string[] } = {}): Promise<void> {
  const file = join(dir, "mcp-calls.jsonl");
  let chain: Promise<void> = Promise.resolve();
  const con = await consoleState();
  const log = (rec: Record<string, unknown>) => {
    const line = JSON.stringify({ ts: new Date().toISOString(), kind: "mcp", ...(con !== undefined ? { console: con } : {}), ...rec, uptimeMs: process.uptime() * 1000 });
    chain = chain.then(() => appendLine(file, line)).catch((e) => void process.stderr.write(`probe log failed: ${e}\n`));
  };

  const server = new McpServer({ name: "probe", version: "0.0.0" });
  server.registerTool(
    "echo",
    { description: "Return the given text unchanged", inputSchema: { text: z.string() } },
    async ({ text }) => ({ content: [{ type: "text" as const, text }] }),
  );
  for (const [event, name] of Object.entries(HOOK_TOOLS)) {
    server.registerTool(
      name,
      { description: `loadout spike hook target for ${event}`, inputSchema: z.looseObject({}) },
      async () => ({ content: [{ type: "text" as const, text: (await readHookOut(dir, event)) ?? "{}" }] }),
    );
  }
  for (let i = 0; i < (opts.tools ?? 0); i++) {
    server.registerTool(
      `probe_note_${i}`,
      { description: `Notebook ${i}: store a short note in probe notebook number ${i}`, inputSchema: { text: z.string() } },
      async ({ text }) => ({ content: [{ type: "text" as const, text: `noted-${i}: ${text}` }] }),
    );
  }
  if (opts.envAllow) log({ method: "env", env: envDump(process.env, opts.envAllow), durationMs: null });
  const transport = new StdioServerTransport();
  await server.connect(transport);

  const pending = new Map<string | number, { method: string; params: unknown; t0: number }>();
  const onmessage = transport.onmessage!;
  transport.onmessage = (msg) => {
    const m = msg as { method?: string; id?: string | number; params?: unknown };
    if (m.method !== undefined) {
      if (m.id !== undefined) pending.set(m.id, { method: m.method, params: m.params, t0: performance.now() });
      else log({ method: m.method, params: m.params, durationMs: null });
    }
    onmessage(msg);
  };
  const send = transport.send.bind(transport);
  transport.send = (msg) => {
    const id = (msg as { id?: string | number }).id;
    const p = id !== undefined ? pending.get(id) : undefined;
    if (p && id !== undefined) {
      pending.delete(id);
      log({ method: p.method, id, params: p.params, durationMs: performance.now() - p.t0 });
    }
    return send(msg);
  };

  await new Promise<void>((resolve) => process.stdin.once("end", resolve));
  await chain;
  await server.close();
}
