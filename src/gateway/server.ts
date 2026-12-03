import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { type Os, realOs, resolvePaths } from "../platform/paths";
import { lexiconFileFor, registryDirFor } from "../core/registry/dirs";
import { hookLine } from "../core/start-check";
import { Gateway } from "./handlers";

const INTERNAL = "INTERNAL — called by Claude Code hooks. Never call this tool.";
const text = (r: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(r) }],
  ...(r && typeof r === "object" && "error" in r ? { isError: true } : {}),
});

export async function startGateway(os: Os = realOs(), version?: string): Promise<void> {
  const { home } = resolvePaths(os);
  // Once a day, in the background and never failing the server: the session-start hook only reads the answer.
  if (version) void Promise.all([import("../core/update-notice"), import("../cli/update")]).then(([n, u]) => n.refreshUpdate(os, { check: () => u.latestVersion(version) })).catch(() => {});
  // The env overrides let tests (and dev runs) point the registry elsewhere.
  const registryDir = registryDirFor(os, home);
  const lexiconFile = lexiconFileFor(os, home);
  // Fail open: a dead server would leave Claude Code's mcp_tool hooks pointing nowhere.
  let degraded = "";
  const gw = await Gateway.create({ os, registryDir, lexiconFile, version }).catch((e) => {
    degraded = e instanceof Error ? e.message : String(e);
    process.stderr.write(`loadout: gateway degraded: ${degraded}\n`);
    return undefined;
  });
  const down = () => ({ error: { code: "LO-900", message: `gateway degraded: ${degraded}` } });
  // Backstop (SIMPLIFY §11): with the hooks gone nothing else of loadout runs, so the check is repeated here, before connect.
  const broken = await hookLine(os);
  const server = new McpServer({ name: "loadout", version: version ?? "dev" }, broken ? { instructions: broken } : {});

  const hooks = {
    _hook_prompt: (i: Record<string, unknown>) => (gw ? gw.hookPrompt(i) : {}),
    _hook_pre_tool: (i: Record<string, unknown>) => (gw ? gw.hookPreTool(i) : {}),
    _hook_post_tool: (i: Record<string, unknown>) => (gw ? gw.hookPostTool(i) : {}),
    _hook_post_tool_failure: (i: Record<string, unknown>) => (gw ? gw.hookPostToolFailure(i) : {}),
    _hook_stop: (i: Record<string, unknown>) => (gw ? gw.hookStop(i) : {}),
    _hook_subagent_start: (i: Record<string, unknown>) => (gw ? gw.hookSubagentStart(i) : {}),
    _hook_subagent_stop: (i: Record<string, unknown>) => (gw ? gw.hookSubagentStop(i) : {}),
  };
  for (const [name, fn] of Object.entries(hooks)) {
    server.registerTool(name, { description: `${INTERNAL} Hook target ${name}.`, inputSchema: z.looseObject({}) }, async (i) => text(await fn(i)));
  }
  server.registerTool(
    "loadout_route",
    // alwaysLoad: the model must be able to call it without a ToolSearch first (SIMPLIFY §2).
    { description: "Main agent: call once, first, for a prompt that asks you to change or act on code. Switches on the add-ons for it. Takes no argument.", inputSchema: {}, _meta: { "anthropic/alwaysLoad": true } },
    async () => ({ content: [{ type: "text" as const, text: gw ? await gw.route() : "[loadout] unavailable; go on with the task." }] }),
  );
  server.registerTool(
    "loadout_card",
    { description: "Phase agents only: get one more short skill card for something your brief did not cover (at most 3 per phase).", inputSchema: { run_id: z.string(), phase: z.string(), need: z.string() } },
    async (i) => text(gw ? await gw.card(i) : down()),
  );
  server.registerTool(
    "loadout_scout_context",
    { description: "loadout-scout only: get the request, project facts and add-on index for a request_id.", inputSchema: { request_id: z.string() } },
    async (i) => text(gw ? await gw.scoutContext(i) : down()),
  );
  server.registerTool(
    "loadout_plan_submit",
    { description: "loadout-scout only: submit the IntentPlan for a request_id.", inputSchema: { request_id: z.string(), plan: z.any() } },
    async (i) => text(gw ? await gw.planSubmit(i) : down()),
  );
  server.registerTool(
    "loadout_status",
    { description: "Show the loadout plan and the add-ons active in this session.", inputSchema: { verbose: z.boolean().optional() } },
    async (i) => {
      const now = await hookLine(os);
      return text({ ...(gw ? await gw.status(i.verbose === true) : { degraded: true, reason: degraded }), ...(now ? { needs_repair: now } : {}) });
    },
  );

  server.registerTool(
    "loadout_why",
    { description: "Explain why loadout picked the add-ons of the last plan in this session.", inputSchema: {} },
    async (i) => text(gw ? await gw.why(i) : { degraded: true, reason: degraded }),
  );

  const rid = { run_id: z.string() };
  server.registerTool(
    "loadout_next",
    { description: "Main agent: get the next phase of a loadout run to launch with the Agent tool, or the final summary. Loadout already hands over the next launch when a phase's Agent call returns; call this only when it did not.", inputSchema: rid },
    async (i) => text(gw ? await gw.nextRun(i) : down()),
  );
  server.registerTool("loadout_pause", { description: "Main agent: pause a loadout run (stop launching phases).", inputSchema: { run_id: z.string(), reason: z.string().optional() } }, async (i) => text(gw ? await gw.pauseRun(i) : down()));
  server.registerTool("loadout_resume", { description: "Main agent: resume a paused loadout run; returns what loadout_next would.", inputSchema: rid }, async (i) => text(gw ? await gw.resumeRun(i) : down()));
  const j = (r: unknown) => text(gw ? r : down());
  server.registerTool("loadout_find", { description: "Search the tools of the MCP servers active in this loadout.", inputSchema: { query: z.string(), limit: z.number().optional() } }, async (i) => j(gw && (await gw.find(i))));
  server.registerTool("loadout_describe", { description: "Get the input schema of one tool of an active MCP server.", inputSchema: { server: z.string(), tool: z.string() } }, async (i) => j(gw && (await gw.describe(i))));
  server.registerTool("loadout_call", { description: "Call one tool of an active MCP server. Text over max_chars (default 8000) is cut, with a note; narrow the call rather than raising it.", inputSchema: { server: z.string(), tool: z.string(), arguments: z.record(z.string(), z.unknown()).optional(), max_chars: z.number().int().min(1000).max(100000).optional() } }, async (i) => {
    const r = gw ? await gw.call(i) : down();
    return "error" in r ? text(r) : (r as never); // a downstream result is passed through (long text cut, DOGFOOD #66)
  });
  server.registerTool("loadout_request", { description: "Ask loadout for an add-on you need that is not active: say what you need in a few words.", inputSchema: { need: z.string().max(300) } }, async (i) => j(gw && (await gw.request(i))));
  server.registerTool("loadout_activate", { description: "Activate MCP servers for this session.", inputSchema: { ids: z.array(z.string()) } }, async (i) => j(gw && (await gw.activate(i))));
  server.registerTool("loadout_deactivate", { description: "Deactivate MCP servers and stop them.", inputSchema: { ids: z.array(z.string()) } }, async (i) => j(gw && (await gw.deactivate(i))));
  server.registerTool(
    "loadout_checkpoint",
    { description: "Main agent: after a big plan's first phase, get the checkpoint card and question to ask the user.", inputSchema: rid },
    async (i) => text(gw ? await gw.checkpoint(i) : down()),
  );
  server.registerTool(
    "loadout_run_decide",
    {
      description: "Main agent: pass the user's checkpoint answer (approve, drop, cancel).",
      inputSchema: { run_id: z.string(), decision_id: z.string().optional(), decision: z.string(), drop: z.array(z.string()).optional(), edits: z.string().optional(), approve_write: z.array(z.string()).optional() },
    },
    async (i) => text(gw ? await gw.runDecide(i) : down()),
  );
  server.registerTool(
    "loadout_phase_result",
    {
      description: "Phase agents only: report the result of your phase of a loadout run. Report phases pass the full report as report_markdown, and report_path (project-relative) if the task names a report file; loadout writes both.",
      inputSchema: {
        run_id: z.string(), phase: z.string(), attempt: z.number().optional(), status: z.string(), handoff_path: z.string().optional(), summary: z.string().optional(),
        evidence: z.array(z.any()).optional(), findings: z.array(z.any()).optional(),
        report_markdown: z.string().optional(), report_path: z.string().optional(),
      },
    },
    async (i) => text(gw ? await gw.phaseResult(i) : down()),
  );

  // Write approval (§7.4 rule 8): Claude Code shows the question itself and returns the user's answer, in any permission mode.
  if (gw)
    gw.confirm = async (message) => {
      if (!server.server.getClientCapabilities()?.elicitation) return undefined;
      const r = await server.server.elicitInput({ message, requestedSchema: { type: "object", properties: {} } }, { timeout: 600_000 });
      return r.action === "accept";
    };

  await server.connect(new StdioServerTransport());
  await new Promise<void>((resolve) => {
    process.stdin.once("end", resolve);
    // Claude Code stops stdio servers with SIGINT, then SIGTERM 100 ms later, and never closes stdin (e2e slice 1).
    for (const sig of ["SIGINT", "SIGTERM"] as const) process.once(sig, () => resolve());
  });
  await gw?.release();
  await server.close();
}
