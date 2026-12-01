import { mkdir, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { compile, DIST, hostTarget, LOADOUT_ENTRY, outName } from "../../scripts/build";
import type { RunOutcome, Spike } from "../spikes/harness/spike";
import { type SessionEvidence, session, setup } from "./slice1";

type Rec = Record<string, unknown>;
export const TURN = "First plan the architecture of a tiny word-count function in utils.py, then write the code, then write pytest tests for it. Do these as three separate phases. +split";
export const APPROVE = "Approve";

export interface RunEvidence { tier: string; status: string; phases: { key: string; kind: string; status: string }[] }

// Pass rule (spec): a big run, architecture done in the main session, checkpoint reached, the user's "Approve" turned into run_decide, a later phase reported through phase_result with the gate passed, the run completed and its agent files were released.
export function judgeSlice11(a: SessionEvidence, run: RunEvidence | null): RunOutcome {
  const notes: string[] = [];
  const calls = (n: string) => a.mcpCalls.filter((c) => c.name === `mcp__loadout__loadout_${n}`);
  const passed = calls("phase_result").filter((c) => JSON.stringify(c.result ?? "").includes('"gate":"passed"') || JSON.stringify(c.result ?? "").includes('\\"gate\\":\\"passed\\"'));
  const approved = calls("run_decide").some((c) => (c.input as Rec | undefined)?.decision === "approve");
  if (!run) notes.push("no run.json was written");
  if (run && run.tier !== "big") notes.push(`the plan was ${run.tier}, not big (the scout chose differently)`);
  if (run && !calls("checkpoint").length) notes.push("the main agent never called loadout_checkpoint");
  if (run && calls("checkpoint").length && !approved) notes.push("the approval turn never produced loadout_run_decide(approve)");
  if (run && approved && !passed.length) notes.push("no phase_result passed its gate");
  if (run && run.status !== "completed") notes.push(`run ended ${run.status}: ${run.phases.map((p) => `${p.key}=${p.status}`).join(" ")}`);
  if ((a.agentsAfter ?? []).length) notes.push(`phase agent files left after the session: ${a.agentsAfter!.join(", ")}`);
  return { verdict: notes.length ? "no-go" : "go", notes, numbers: { tier: run?.tier ?? null, run: run?.status ?? null, phases: run?.phases.map((p) => p.status) ?? [], checkpoint: calls("checkpoint").length, approved, next: calls("next").length, gatesPassed: passed.length } as Rec };
}

async function readRun(project: string): Promise<RunEvidence | null> {
  const dir = join(project, ".loadout", "runs");
  for (const id of await readdir(dir).catch(() => [] as string[])) {
    try {
      return JSON.parse(await readFile(join(dir, id, "run.json"), "utf8")) as RunEvidence;
    } catch {}
  }
  return null;
}

export const slice11: Spike = {
  id: "E2E-slice11",
  async prepare() {
    await mkdir(DIST, { recursive: true });
    const out = join(DIST, outName("loadout", hostTarget()));
    await compile(LOADOUT_ENTRY, out);
    return { probe: out, numbers: {} };
  },
  async runOnce({ sb, probe, token }) {
    await setup(sb, probe, false, []);
    const a = await session(sb, token, "a", [TURN, APPROVE, "continue"], 0.9);
    const o = judgeSlice11(a.ev, await readRun(sb.project));
    return { ...o, notes: [...o.notes, ...a.notes], numbers: { ...o.numbers, settled: a.settled, costUsd: a.cost } };
  },
};
