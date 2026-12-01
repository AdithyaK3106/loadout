import { mkdir, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { compile, DIST, hostTarget, LOADOUT_ENTRY, outName } from "../../scripts/build";
import type { RunOutcome, Spike } from "../spikes/harness/spike";
import { type SessionEvidence, session, setup } from "./slice1";

type Rec = Record<string, unknown>;
export const TURN = "Do this in two separate phases. Phase 1 (code): add a function reverse_words(text) to utils.py that reverses the order of the words. Phase 2 (tests): add pytest tests for reverse_words in test_utils.py. +split";
const PHASE_AGENT = /^lo-r[a-z0-9]{5}-p\d+-[a-z]+$/;

export interface RunEvidence { status: string; phases: { key: string; status: string }[] }

// Pass rule (spec): a run was created, a phase agent was launched (the hook hands over each launch, so loadout_next is optional), ran and reported through phase_result with the gate passed, the run completed, and its agent files were released.
export function judgeSlice10(a: SessionEvidence, run: RunEvidence | null): RunOutcome {
  const notes: string[] = [];
  const next = a.mcpCalls.filter((c) => c.name === "mcp__loadout__loadout_next");
  const results = a.mcpCalls.filter((c) => c.name === "mcp__loadout__loadout_phase_result");
  const passed = results.filter((c) => JSON.stringify(c.result ?? "").includes('\\"gate\\":\\"passed\\"') || JSON.stringify(c.result ?? "").includes('"gate":"passed"'));
  // A phase launch carries the description "loadout pN kind" and the installed lo-phase-<kind> agent name.
  const launched = JSON.stringify(a.events).match(/"description":"loadout p\d+ [a-z]+"|lo-phase-[a-z]+/g)?.filter((n) => n.startsWith('"') || PHASE_AGENT.test(n)) ?? [];
  if (!run) notes.push("no run.json was written (the plan was not medium, or the run was not created)");
  if (run && !launched.length) notes.push("no phase launch appeared in the session");
  if (run && !results.length) notes.push("no phase agent called loadout_phase_result");
  if (run && results.length && !passed.length) notes.push("no phase_result passed its gate");
  if (run && run.status !== "completed") notes.push(`run ended ${run.status}: ${run.phases.map((p) => `${p.key}=${p.status}`).join(" ")}`);
  if ((a.agentsAfter ?? []).length) notes.push(`phase agent files left after the session: ${a.agentsAfter!.join(", ")}`);
  return { verdict: notes.length ? "no-go" : "go", notes, numbers: { run: run?.status ?? null, phases: run?.phases.map((p) => p.status) ?? [], nextCalls: next.length, resultCalls: results.length, gatesPassed: passed.length, launched: [...new Set(launched)] } as Rec };
}

async function readRun(project: string): Promise<RunEvidence | null> {
  const dir = join(project, ".loadout", "runs");
  const ids = await readdir(dir).catch(() => [] as string[]);
  for (const id of ids) {
    try {
      const r = JSON.parse(await readFile(join(dir, id, "run.json"), "utf8")) as RunEvidence;
      return r;
    } catch {}
  }
  return null;
}

export const slice10: Spike = {
  id: "E2E-slice10",
  async prepare() {
    await mkdir(DIST, { recursive: true });
    const out = join(DIST, outName("loadout", hostTarget()));
    await compile(LOADOUT_ENTRY, out);
    return { probe: out, numbers: {} };
  },
  async runOnce({ sb, probe, token }) {
    await setup(sb, probe, false, []);
    const a = await session(sb, token, "a", [TURN], 0.8);
    const o = judgeSlice10(a.ev, await readRun(sb.project));
    return { ...o, notes: [...o.notes, ...a.notes], numbers: { ...o.numbers, settled: a.settled, costUsd: a.cost } };
  },
};
