type Rec = Record<string, unknown>;
type Entry = { matcher?: string; hooks: { statusMessage?: string; [k: string]: unknown }[] };

// ARCH §8.2 entries for the events the gateway serves so far; every input carries the hook token.
// Entries are found again by a statusMessage from OUR_MESSAGES.
// `cmd` is the shell command line that runs this binary ("/path/loadout" or "bun run /path/main.ts"); without it the command hooks are left out.
export function loadoutHooks(token: string, cmd?: string): { [event: string]: Entry[] } {
  const entry = (tool: string, timeout: number, statusMessage: string, input: Rec, matcher?: string): Entry => ({
    ...(matcher ? { matcher } : {}),
    hooks: [{ type: "mcp_tool", server: "loadout", tool, timeout, statusMessage, input: { ...input, hook_token: token } }],
  });
  const agent = { session_id: "${session_id}", agent_id: "${agent_id}", agent_type: "${agent_type}" };
  const command = (sub: string, timeout: number, statusMessage: string, matcher?: string): Entry => ({
    ...(matcher ? { matcher } : {}),
    hooks: [{ type: "command", command: `${cmd} hook ${sub}`, timeout, statusMessage }],
  });
  return {
    ...(cmd ? { SessionStart: [command("session-start", 5, "loadout: session", "startup|clear|resume|compact")], SessionEnd: [command("session-end", 2, "loadout: release")] } : {}),
    UserPromptSubmit: [entry("_hook_prompt", 30, "loadout: routing", { session_id: "${session_id}", prompt_id: "${prompt_id}", prompt: "${prompt}", cwd: "${cwd}", permission_mode: "${permission_mode}", transcript_path: "${transcript_path}" })],
    PreToolUse: [entry("_hook_pre_tool", 3, "loadout: guard", { ...agent, tool_name: "${tool_name}", tool_input: "${tool_input}", tool_use_id: "${tool_use_id}", permission_mode: "${permission_mode}", cwd: "${cwd}" }, "^(Edit|Write|MultiEdit|NotebookEdit|Bash|Agent|Task|mcp__loadout__loadout_.*)$")],
    PostToolUse: [entry("_hook_post_tool", 3, "loadout: log", { ...agent, tool_name: "${tool_name}", tool_input: "${tool_input}", tool_response: "${tool_response}", tool_use_id: "${tool_use_id}" }, "^(Skill|Agent|Task|Bash|Edit|Write|MultiEdit|AskUserQuestion|CronCreate|mcp__(?!loadout___hook_).*)$")],
    PostToolUseFailure: [entry("_hook_post_tool_failure", 3, "loadout: log", { ...agent, tool_name: "${tool_name}", tool_input: "${tool_input}", tool_use_id: "${tool_use_id}", is_interrupt: "${is_interrupt}", error: "${error}" }, "^(Bash|Agent|Task)$")],
    Stop: [entry("_hook_stop", 3, "loadout: run check", { session_id: "${session_id}", stop_hook_active: "${stop_hook_active}" })],
    SubagentStart: [entry("_hook_subagent_start", 3, "loadout: phase", { ...agent })],
    SubagentStop: [entry("_hook_subagent_stop", 5, "loadout: gate", { ...agent, agent_transcript_path: "${agent_transcript_path}", last_assistant_message: "${last_assistant_message}", stop_hook_active: "${stop_hook_active}" }, "^(loadout-scout|lo-.*)$")],
  };
}

const OUR_MESSAGES = new Set(["loadout", "loadout: session", "loadout: release", "loadout: routing", "loadout: guard", "loadout: log", "loadout: run check", "loadout: phase", "loadout: gate"]);
const isOurHook = (h: { statusMessage?: unknown }) => typeof h?.statusMessage === "string" && OUR_MESSAGES.has(h.statusMessage);
const isOurs = (e: Entry) => Array.isArray(e?.hooks) && e.hooks.some(isOurHook);

// Refuses settings shapes we would have to guess about, before anything is changed.
export function checkShape(settings: Rec): void {
  const hooks = settings.hooks;
  if (hooks !== undefined && (typeof hooks !== "object" || hooks === null || Array.isArray(hooks))) throw new Error('settings.json: "hooks" must be an object');
  for (const [ev, list] of Object.entries((hooks ?? {}) as Rec)) if (!Array.isArray(list)) throw new Error(`settings.json: hooks.${ev} must be a list`);
  const p = settings.permissions as Rec | undefined;
  if (p !== undefined && (typeof p !== "object" || p === null || (p.allow !== undefined && !Array.isArray(p.allow)))) throw new Error("settings.json: permissions.allow must be a list");
}

// Drops every loadout entry, keeps everything else (and drops event keys left empty by it).
export function removeHooks(settings: Rec): Rec {
  const hooks = settings.hooks as { [event: string]: Entry[] } | undefined;
  if (!hooks || typeof hooks !== "object") return settings;
  const kept: { [event: string]: Entry[] } = {};
  for (const [ev, list] of Object.entries(hooks)) {
    // Only our own hooks go; a user hook that shares an entry with one stays.
    const rest = Array.isArray(list) ? list.flatMap((e) => (isOurs(e) ? (e.hooks.some((h) => !isOurHook(h)) ? [{ ...e, hooks: e.hooks.filter((h) => !isOurHook(h)) }] : []) : [e])) : list;
    if (!Array.isArray(rest) || rest.length) kept[ev] = rest;
  }
  const { hooks: _drop, ...others } = settings;
  return Object.keys(kept).length ? { ...others, hooks: kept } : others;
}

// Idempotent: old loadout entries go first, so a reinstall (new token) never doubles up.
export function mergeHooks(settings: Rec, token: string, cmd?: string): Rec {
  const base = removeHooks(settings);
  const hooks = { ...((base.hooks as { [event: string]: Entry[] } | undefined) ?? {}) };
  for (const [ev, list] of Object.entries(loadoutHooks(token, cmd))) hooks[ev] = [...(hooks[ev] ?? []), ...list];
  return { ...base, hooks };
}

export function hookTokens(settings: Rec): string[] {
  const hooks = (settings.hooks ?? {}) as { [event: string]: Entry[] };
  return Object.values(hooks).flatMap((l) => (Array.isArray(l) ? l : []).filter(isOurs).flatMap((e) => e.hooks.filter((h) => h.type === "mcp_tool").map((h) => String((h.input as Rec | undefined)?.hook_token ?? ""))));
}

// Events whose loadout entry has another matcher than this binary installs (an install from an older version).
export const staleMatchers = (settings: Rec): string[] => {
  const want = loadoutHooks("", "loadout");
  return Object.entries((settings.hooks ?? {}) as { [event: string]: Entry[] }).filter(([ev, l]) => want[ev] && Array.isArray(l) && l.some((e) => isOurs(e) && e.matcher !== want[ev]![0]!.matcher)).map(([ev]) => ev).sort();
};

export const hookEvents = (settings: Rec): string[] => Object.entries((settings.hooks ?? {}) as { [event: string]: Entry[] }).filter(([, l]) => Array.isArray(l) && l.some(isOurs)).map(([ev]) => ev).sort();

// Permissions are only added with consent, and never for loadout_call (ARCH §8.2 / FR-I6).
export const ALLOW_TOOLS = [
  "scout_context", "plan_submit", "route", "status", "request", "activate", "deactivate", "checkpoint", "run_decide", "next", "phase_result", "pause", "resume", "why", "find", "describe", "card",
].map((t) => `mcp__loadout__loadout_${t}`);

// A command line for a hook: the program and its arguments, each quoted for the platform shell.
export function commandLine(parts: string[], platform: NodeJS.Platform = process.platform): string {
  const q = (p: string) => (platform === "win32" ? `"${p.replace(/"/g, '\\"')}"` : /^[\w@%+=:,./-]+$/.test(p) ? p : `'${p.replace(/'/g, `'\\''`)}'`);
  return parts.map(q).join(" ");
}
