import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readJsonWithBak, writeJsonAtomic } from "../../platform/fsx";
import { LoadoutError } from "../../platform/errors";
import type { Settings } from "../settings";
import type { PhaseKind } from "../types";

export type PhaseStatus = "pending" | "running" | "done" | "failed" | "interrupted";
// What a finished subagent reports about itself (the Agent tool result), summed over attempts.
export interface Usage { model: string; total: number; input: number; output: number; cache_read: number; cache_creation: number; ms: number; calls: number }
export interface Finding { id?: string; severity: string; file: string; line?: number; title?: string; repro: string; from?: string } // from: the bug hunt whose findings hit the fix cap
export interface PhaseState {
  key: string; kind: PhaseKind; goal: string; model: string; effort: string; read_only: boolean; depends_on: string[];
  usage?: Usage; cards?: string[]; agent_ids?: string[]; launch_tu?: string; parallel_group?: string; recheck?: boolean; semantic_blocks?: number; red?: boolean; wrote_test?: boolean; test_first_blocks?: number; area_blocks?: number; inputs?: string[]; model_note?: string; launch_model?: string; runs_in: "main" | "subagent"; skills: string[]; mcp?: string[]; agent: string; handoff: { path: string; required_sections: string[] };
  status: PhaseStatus; attempts: number; gate_failures: number; launched_at?: string; missing?: string[];
  result?: { status: string; summary: string; findings?: Finding[] };
}
export interface Await { key: string; at: number; handed?: number; sent?: number; tu?: string }
export interface Run {
  schema_version: 1; run_id: string; plan_id: string; session_id: string; tier: "medium" | "big";
  status: "phase1" | "awaiting_checkpoint" | "running" | "paused" | "completed" | "failed" | "cancelled"; created_at: string; updated_at: string;
  fix_loop?: { round: number; max_rounds: number; escalate_after: number }; unresolved?: Finding[];
  paused_from?: "running" | "phase1" | "awaiting_checkpoint"; awaiting_start?: Await[]; // phases handed out that no subagent has started for yet
  profile?: string; profile_reason?: string; fix_skills?: string[]; config?: Settings; models?: Record<string, string>; title?: string; request?: string; scratch?: string; last_decision?: string; turn: number; phases: PhaseState[];
}

export const RUN_ID = /^r[a-z0-9]{5}$/;
export const runDir = (project: string, run: string) => join(project, ".loadout", "runs", run);
const runFile = (project: string, run: string) => join(runDir(project, run), "run.json");

export function newRunId(): string {
  const b = crypto.getRandomValues(new Uint8Array(5));
  return `r${Array.from(b, (x) => "0123456789abcdefghijklmnopqrstuvwxyz"[x % 36]).join("")}`;
}

export async function saveRun(project: string, run: Run): Promise<void> {
  await mkdir(runDir(project, run.run_id), { recursive: true });
  // run files are scratch: keep them out of the user's git status; "wx" never replaces a .gitignore the user wrote
  await writeFile(join(project, ".loadout", ".gitignore"), "*\n", { flag: "wx" }).catch(() => {});
  await writeJsonAtomic(runFile(project, run.run_id), run);
}

export async function loadRun(project: string, id: unknown): Promise<Run> {
  if (typeof id !== "string" || !RUN_ID.test(id)) throw new LoadoutError("LO-201", "unknown run");
  const r = await readJsonWithBak<Run>(runFile(project, id)).catch(() => undefined);
  const v = r?.value;
  if (!v || v.schema_version !== 1 || v.run_id !== id || !Array.isArray(v.phases)) throw new LoadoutError("LO-201", "unknown run");
  if (v.awaiting_start && !Array.isArray(v.awaiting_start)) v.awaiting_start = [v.awaiting_start]; // written before parallel phases
  return v;
}
