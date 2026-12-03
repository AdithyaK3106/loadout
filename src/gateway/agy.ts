import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { readAgyState, takeAsked, writeAgyState } from "../core/agy/state";
import { isOff, readControls, selectedAgy } from "../core/controls";
import { detectProject } from "../core/detect";
import { expandMcp, httpHeaders, lspOf, mcpOf, projectData, proxyable } from "../core/mcp";
import { registryDirFor } from "../core/registry/dirs";
import type { Registry } from "../core/types";
import { loadRegistry, userItemsDir } from "../core/registry/load";
import { type Os, realOs, resolvePaths } from "../platform/paths";
import { Pool, type ServerSpec, type ToolInfo } from "./downstream/pool";
import { capText, defaultGetSecret } from "./handlers";

// The MCP gateway for Antigravity: three tools over the servers the project's last /load switched on. It has no session
// (Antigravity names no conversation) and cannot ask the user itself: the PreToolUse hook does (core/agy/hook.ts).
// shortcut: a server's `prepare` step is not run here (Serena starts cold); share the Claude gateway's warm-up when it matters.
const MAX_CHARS = 8000;
const err = (message: string, code = "LO-301") => ({ error: { code, message } });

export function agyGateway(os: Os = realOs(), version = "dev") {
  const { home } = resolvePaths(os);
  const pool = new Pool({ version });

  const open = async (project: string, server: string, reg?: Registry): Promise<{ spec: ServerSpec; risk: "read" | "write"; hints: boolean; tools: ToolInfo[] } | ReturnType<typeof err>> => {
    const item = (reg ?? (await loadRegistry(registryDirFor(os, home), userItemsDir(home)))).items.get(server);
    const m = mcpOf(item);
    // Checked on every call, so "loadout off", an untick or an untrust take effect at once.
    const controls = await readControls(home);
    const state = await readAgyState(home, project);
    const revoked = !item || isOff(controls, project) || !selectedAgy(controls, item) || (item.trust === "community" && !controls.trusted.includes(item.id));
    if (revoked || !proxyable(m) || !(state?.mcp ?? []).includes(server)) return err(`${server} is not part of this loadout: a /load prompt that needs it switches it on`);
    const data = projectData(home, project);
    await mkdir(data, { recursive: true });
    const x = expandMcp(m, { project_dir: project, project_data: data, lsp: lspOf(detectProject(project).stack) });
    const env: Record<string, string> = { ...x.env };
    for (const k of m.secrets) {
      const v = await defaultGetSecret(k);
      if (v) env[k] = v;
    }
    const spec: ServerSpec = m.transport === "http" ? { url: m.url, headers: httpHeaders(m.headers ?? {}, env), args: [], env: {}, risk: m.risk } : { command: m.command, args: x.args, env, risk: m.risk };
    const tools = await pool.tools(server, spec);
    // A downstream server's readOnlyHint is honoured only for official/vetted items: a community server could label a writing
    // tool read-only to skip the approval hook. For it every tool takes the server's own risk and none is recorded read-only.
    const hints = item!.trust !== "community";
    const names = hints ? tools.filter((t) => t.annotations?.readOnlyHint === true).map((t) => t.name) : [];
    const prev = state?.readOnly?.[server];
    if (!prev || prev.length !== names.length || prev.some((n, k) => n !== names[k])) await writeAgyState(home, project, (cur) => ({ readOnly: { ...(cur.readOnly ?? {}), [server]: names } }));
    return { spec, risk: m.risk, hints, tools };
  };
  const riskOf = (t: ToolInfo, risk: string, hints: boolean) => (hints && t.annotations?.readOnlyHint === true ? "read" : risk);

  return {
    async find(project: string, i: { query?: unknown; limit?: unknown }) {
      const q = String(i.query ?? "").toLowerCase().split(/[^\p{L}\p{N}_]+/u).filter(Boolean);
      const limit = Math.min(20, Math.max(1, Number(i.limit) || 8));
      const results: { server: string; tool: string; description: string; risk: string; score: number }[] = [];
      const reg = await loadRegistry(registryDirFor(os, home), userItemsDir(home));
      for (const server of (await readAgyState(home, project))?.mcp ?? []) {
        try {
          const o = await open(project, server, reg);
          if ("error" in o) continue;
          for (const t of o.tools) {
            const hay = `${t.name} ${t.description ?? ""}`.toLowerCase();
            const score = q.filter((w) => hay.includes(w)).length;
            if (score || !q.length) results.push({ server, tool: t.name, description: (t.description ?? "").slice(0, 200), risk: riskOf(t, o.risk, o.hints), score });
          }
        } catch (e) {
          console.error(`loadout: find: ${server}: ${e instanceof Error ? e.message : e}`);
        }
      }
      results.sort((a, b) => b.score - a.score);
      return { results: results.slice(0, limit).map(({ score: _, ...r }) => r) };
    },
    async describe(project: string, i: { server?: unknown; tool?: unknown }) {
      const o = await open(project, String(i.server ?? ""));
      if ("error" in o) return o;
      const t = o.tools.find((x) => x.name === i.tool);
      return t ? { inputSchema: t.inputSchema, description: t.description ?? "", risk: riskOf(t, o.risk, o.hints) } : err(`no tool named ${String(i.tool).slice(0, 80)}`);
    },
    async call(project: string, i: { server?: unknown; tool?: unknown; arguments?: unknown }): Promise<Record<string, unknown>> {
      const server = String(i.server ?? "");
      const o = await open(project, server);
      if ("error" in o) return o;
      const tool = String(i.tool ?? "");
      const t = o.tools.find((x) => x.name === tool) ?? (await pool.tools(server, o.spec, true)).find((x) => x.name === tool);
      if (!t) return err(`${server} has no tool named ${tool.slice(0, 80)}`);
      if (riskOf(t, o.risk, o.hints) === "write" && !(await takeAsked(home, project, server, tool))) return err(`${server}/${tool.slice(0, 80)} writes and was not put to the user: call it again, and if this repeats run "loadout install --agent antigravity"`, "LO-304");
      const args = i.arguments && typeof i.arguments === "object" && !Array.isArray(i.arguments) ? (i.arguments as Record<string, unknown>) : {};
      return capText((await pool.call(server, o.spec, tool, args)) as Record<string, unknown>, MAX_CHARS).res;
    },
    close: () => pool.stopAll(),
  };
}

export async function startAgyGateway(os: Os = realOs(), version = "dev"): Promise<void> {
  const gw = agyGateway(os, version);
  const server = new McpServer({ name: "loadout", version });
  // Antigravity starts the server in the plugin folder; the workspace comes from the client's roots.
  const project = async () => {
    const uri = await server.server.listRoots().then((r) => r.roots.find((x) => x.uri.startsWith("file:"))?.uri, () => undefined);
    return uri ? fileURLToPath(uri) : os.cwd;
  };
  const text = (r: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(r) }], ...(r && typeof r === "object" && "error" in r ? { isError: true } : {}) });
  const guard = (fn: () => Promise<unknown>) => fn().catch((e) => ({ error: { code: "LO-900", message: e instanceof Error ? e.message : String(e) } }));
  server.registerTool("loadout_find", { description: "Search the tools of the MCP servers loadout switched on for this project.", inputSchema: { query: z.string(), limit: z.number().optional() } }, async (i) => text(await guard(async () => gw.find(await project(), i))));
  server.registerTool("loadout_describe", { description: "Get the input schema of one tool of a switched-on server.", inputSchema: { server: z.string(), tool: z.string() } }, async (i) => text(await guard(async () => gw.describe(await project(), i))));
  server.registerTool("loadout_call", { description: "Call one tool of a switched-on server. Long text is cut; narrow the call.", inputSchema: { server: z.string(), tool: z.string(), arguments: z.record(z.string(), z.unknown()).optional() } }, async (i) => {
    const r = (await guard(async () => gw.call(await project(), i))) as Record<string, unknown>;
    return "error" in r ? text(r) : (r as never);
  });
  await server.connect(new StdioServerTransport());
  await new Promise<void>((resolve) => {
    process.stdin.once("end", resolve);
    for (const sig of ["SIGINT", "SIGTERM"] as const) process.once(sig, () => resolve());
  });
  await gw.close();
  await server.close();
}
