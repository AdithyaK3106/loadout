import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { LoadoutError } from "../../platform/errors";
import { readJsonWithBak, writeJsonAtomic } from "../../platform/fsx";
import { SID_RE } from "../ids";

// What /loadout-why shows. Reasons are the scout's words (cleaned); "dropped" reasons are the gateway's.
export interface LastPlan {
  plan_id: string; tier: string; confidence: number; fallback: boolean; low_confidence: boolean;
  applied: { id: string; reason?: string }[]; dropped: { id: string; why: string }[]; warnings: string[];
}

export interface SessionState {
  schema_version: 1;
  session_id: string;
  gateway_pid: number;
  project_dir: string;
  needs_scout: boolean;
  guard_fired: boolean;
  pending_request?: { id: string; prompt_hash: string; created_at: string; scout_running: boolean };
  current_plan_id?: string;
  run_id?: string;
  stop_blocked_turn?: number;
  turn?: number; // user prompts seen; agent files written in turn N load in N+1
  active: { skills: string[]; agents?: string[]; modes?: string[]; mcp?: string[] };
  vocab: string[];
  cron_prompts: string[];
  tool_callers: Record<string, { agent_type?: string; agent_id?: string; ts: number }>;
  pending_summary?: string;
  write_approved?: string[]; // risk: write servers the user allowed for this session
  last_plan?: LastPlan;
  warnings: string[];
}

const MAX_CALLERS = 500;
const MAX_LIST = 500;

const strs = (v: unknown) => Array.isArray(v) && v.every((x) => typeof x === "string");
// L-3: a state file with the wrong shape is treated as absent rather than crashing a hook later.
function valid(v: unknown): v is SessionState {
  const o = v as Partial<SessionState> | null;
  return !!o && typeof o === "object" && o.schema_version === 1 && typeof o.session_id === "string" && strs(o.vocab) && strs(o.cron_prompts) && strs(o.warnings) && !!o.active && strs(o.active.skills) && !!o.tool_callers && typeof o.tool_callers === "object";
}

// The sid comes from hook input: validate before it becomes a path segment.
export function sessionFile(home: string, sid: string): string {
  if (!SID_RE.test(sid)) throw new LoadoutError("LO-110", "invalid session id", { sid: sid.slice(0, 80) });
  return join(home, "state", "sessions", `${sid}.json`);
}

export async function loadSession(home: string, sid: string, projectDir: string, pid: number): Promise<SessionState> {
  // Both the file and its .bak corrupt: start blank rather than fail the hook for the whole session.
  const r = await readJsonWithBak<SessionState>(sessionFile(home, sid)).catch((e) => {
    if (e instanceof LoadoutError && e.code === "LO-502") return undefined;
    throw e; // a transient EBUSY/EPERM/EACCES must not become a blank session that overwrites the real one
  });
  if (r && valid(r.value)) return r.value;
  return {
    schema_version: 1, session_id: sid, gateway_pid: pid, project_dir: projectDir,
    needs_scout: false, guard_fired: false, active: { skills: [] }, vocab: [], cron_prompts: [], tool_callers: {}, warnings: [],
  };
}

export async function saveSession(home: string, s: SessionState): Promise<void> {
  const file = sessionFile(home, s.session_id);
  const newest = Object.entries(s.tool_callers).sort((a, b) => a[1].ts - b[1].ts).slice(-MAX_CALLERS);
  await mkdir(dirname(file), { recursive: true });
  await writeJsonAtomic(file, { ...s, vocab: s.vocab.slice(-MAX_LIST), cron_prompts: s.cron_prompts.slice(-MAX_LIST), tool_callers: Object.fromEntries(newest) });
}
