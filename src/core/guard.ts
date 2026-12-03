import { blank, parseMaybeJson } from "./hookio";

const CMDS = new Set(["ls", "cat", "head", "tail", "grep", "rg", "find", "pwd", "echo", "wc", "which", "file", "stat", "tree"]);
const GIT_SUBS = new Set(["status", "log", "diff", "show", "branch"]);
const FIND_BAD = new Set(["-delete", "-exec", "-execdir", "-ok", "-okdir", "-fprint", "-fprint0", "-fprintf", "-fls"]);
const BRANCH_OK = new Set(["-a", "-r", "-v", "-vv", "--list", "--show-current", "--all", "--remotes"]);
// Any of ; & ` < > newline $ { or || makes the command mutating (conservative).
// shortcut: splits on every "|" even inside quotes and tokenizes on whitespace, so quoted args with | deny; upgrade if that bites.
// ARCH 7.4 test-runner dry-run flags are not allowlisted yet.
const FORBIDDEN = /[;&`<>\n${]|\|\|/;

// Read-only loadout CLI calls (the scout need not run first for these).
const LOADOUT_READ = new Set(["registry list", "plugins list", "cards list", "ai status", "ai catalog", "ai models", "doctor", "doctor --json"]);

function segmentReadOnly(seg: string): boolean {
  // bash strips quotes and backslashes before running, so flags must be checked without them
  const [cmd, ...args] = seg.trim().replace(/['"\\]/g, "").split(/\s+/);
  if (cmd === "git") {
    const [sub, ...rest] = args;
    if (!sub || !GIT_SUBS.has(sub)) return false;
    if (sub === "branch") return rest.every((a) => BRANCH_OK.has(a));
    return !(sub !== "status" && rest.some((a) => a.startsWith("--output")));
  }
  if (cmd === "loadout" && args[0] === "doctor") return args.slice(1).every((a) => a === "--json");
  // stats takes only the flags src/cli/stats.ts accepts.
  if (cmd === "loadout") return args[0] === "stats" ? args.slice(1).every((a) => /^--(days|json)$|^\d+$/.test(a)) :LOADOUT_READ.has(`${args[0]} ${args[1] ?? ""}`.trim());
  if (!cmd || !CMDS.has(cmd)) return false;
  if (cmd === "find") return !args.some((a) => FIND_BAD.has(a));
  if (cmd === "rg") return !args.some((a) => a === "--pre" || a === "--hostname-bin" || a.startsWith("--hostname-bin=") || a.startsWith("--pre=") || a === "--pre-glob" || a.startsWith("--pre-glob="));
  if (cmd === "tree") return !args.some((a) => a === "-o" || /^-[A-Za-z]*o/.test(a));
  return true;
}

// `cd <plain path>` only changes the directory (dogfood: Claude Code prefixes reads with it).
const PLAIN_CD = /^\s*cd\s+("[^"$`\\]*"|'[^']*'|[^\s;&|$`<>{}'"\\]+)\s*$/;

// A `&&` or `;` chain is read-only when every part is a plain cd or a read-only pipeline (dogfood #15); an empty part denies.
export function isReadOnlyBash(command: string): boolean {
  return command.split(/&&|;/).every((part) => PLAIN_CD.test(part) || (!FORBIDDEN.test(part) && part.split("|").every(segmentReadOnly)));
}

const SCOUT_TOOLS = new Set(["mcp__loadout__loadout_plan_submit", "mcp__loadout__loadout_scout_context"]);
export const PHASE_AGENT = /^lo-phase-[a-z]+$/;
const MUTATING = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

export type GuardInput = { tool_name: string; tool_input: unknown; agent_type?: string };
export type GuardState = {
  needs_scout: boolean;
  guard_fired: boolean;
  request?: { id: string; scout_running: boolean };
};
export type GuardDecision =
  | { kind: "none" }
  | { kind: "deny"; reason: string }
  | { kind: "allow_fallback" }
  | { kind: "allow" };

export function isMutating(tool: string, input: unknown): boolean {
  if (MUTATING.has(tool)) return true;
  if (tool !== "Bash") return false;
  const cmd = (parseMaybeJson(input) as { command?: unknown } | null)?.command;
  return typeof cmd !== "string" || !isReadOnlyBash(cmd);
}

export function guardDecision(i: GuardInput, s: GuardState): GuardDecision {
  const agent = blank(i.agent_type);
  if (SCOUT_TOOLS.has(i.tool_name) && agent !== "loadout-scout") return { kind: "deny", reason: "scout-only tool" };
  if (i.tool_name === "mcp__loadout__loadout_phase_result" || i.tool_name === "mcp__loadout__loadout_card") {
    // Installed phase agents only (lo-phase-<kind>); the gateway checks that the phase is running.
    if (!agent || !PHASE_AGENT.test(agent)) return { kind: "deny", reason: "phase-agent-only tool" };
  }
  if (/^mcp__loadout__loadout_(route|next|pause|resume|checkpoint|run_decide)$/.test(i.tool_name) && agent) return { kind: "deny", reason: "main-agent-only tool" };
  if (!s.needs_scout || agent !== undefined || !isMutating(i.tool_name, i.tool_input)) return { kind: "none" };
  const running = s.request?.scout_running ?? false;
  if (s.guard_fired) return running ? { kind: "allow" } : { kind: "allow_fallback" };
  const id = s.request?.id ?? "unknown";
  return {
    kind: "deny",
    // The retry hint keeps the guard fail-open when the user forbade agents (e2e slice 1 scenario B).
    reason: running
      ? `Wait for loadout-scout (request ${id}) to finish, then retry this edit.`
      : `Run loadout-scout first (request ${id}). If the user asked you not to run agents, retry this edit; loadout will allow it.`,
  };
}
