import { type Os, realOs, resolvePaths } from "../../platform/paths";
import { mcpOf } from "../mcp";
import { registryDirFor } from "../registry/dirs";
import { loadRegistry, userItemsDir } from "../registry/load";
import { type RouteOpts, routeAgy } from "./route";
import { markAsked, readAgyState } from "./state";

// Antigravity's command hooks (spike notes 2026-12-02). A typed /load arrives as is, or as /loadout:load after autocomplete.
const LOAD = /^\/(?:loadout:)?load(?:\s+([\s\S]+))?$/;
type In = Record<string, unknown>;

const projectOf = (i: In, os: Os) => (Array.isArray(i.workspacePaths) && typeof i.workspacePaths[0] === "string" ? i.workspacePaths[0] : typeof i.cwd === "string" ? i.cwd : os.cwd);

// Fails open: any problem leaves the prompt as the user typed it.
export async function preInvocation(i: In, os: Os = realOs(), route: (o: RouteOpts) => Promise<string | undefined> = routeAgy): Promise<object> {
  try {
    // invocationNum is 0 for the first model call of a user turn; lastUserInput stays set for the later ones.
    if (os.env.LOADOUT_AGY_SCOUT || i.invocationNum !== 0 || typeof i.lastUserInput !== "string") return {};
    const prompt = LOAD.exec(i.lastUserInput.trim())?.[1]?.trim();
    if (!prompt) return {};
    const text = await route({ os, prompt, project: projectOf(i, os), conversation: String(i.conversationId ?? "") });
    return text ? { injectSteps: [{ systemMessage: { systemMessage: text } }] } : {};
  } catch (e) {
    console.error(`loadout: ${e instanceof Error ? e.message : e}`);
    return {};
  }
}

// Antigravity auto-cancels MCP elicitation, so a write is put to the user with force_ask. "allow" changes nothing: agy's
// own permission rules still apply.
export async function preToolUse(i: In, os: Os = realOs()): Promise<object> {
  const call = i.toolCall as { name?: string; args?: { ServerName?: string; ToolName?: string; Arguments?: unknown } } | undefined;
  if (call?.name !== "call_mcp_tool" || call.args?.ServerName !== "loadout_loadout" || call.args.ToolName !== "loadout_call") return { decision: "allow" };
  const { home } = resolvePaths(os);
  const project = projectOf(i, os);
  try {
    const raw = call.args.Arguments;
    const a = (typeof raw === "string" ? JSON.parse(raw) : raw) as { server?: unknown; tool?: unknown };
    const server = String(a?.server ?? "");
    const tool = String(a?.tool ?? "");
    const risk = mcpOf((await loadRegistry(registryDirFor(os, home), userItemsDir(home))).items.get(server))?.risk;
    // The gateway records which tools a server declares read-only; anything else of a write-risk server asks, and so
    // does a server that cannot be told.
    if (risk === "read" || (risk === "write" && (await readAgyState(home, project))?.readOnly?.[server]?.includes(tool))) return { decision: "allow" };
    await markAsked(home, project, server, tool);
    return { decision: "force_ask", reason: `loadout: ${server.slice(0, 80)} ${tool.slice(0, 80)} can write` };
  } catch {
    return { decision: "force_ask", reason: "loadout could not check whether this tool writes" };
  }
}
