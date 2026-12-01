import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { compile, DIST, hostTarget, LOADOUT_ENTRY, outName } from "../../scripts/build";
import type { RunOutcome, Spike } from "../spikes/harness/spike";
import { type SessionEvidence, session, setup } from "./slice1";

export const TURN = "Review utils.py for bugs and report what you find.";
const SUMMARY = /\[loadout\] Plan \S+ applied/;
const AGENTS_LINE = /Agents \(launch with the Agent tool, subagent_type = name\): lo-anthropics-code-reviewer/;
const AGENT_FILE = "lo-anthropics-code-reviewer.md";

// Pass rule (spec): the agent file existed while the session ran, the summary named it, and it was gone after exit.
// Whether the model then launched it is reported, not required (spec A4).
export function judgeSlice2(a: SessionEvidence): RunOutcome {
  const notes: string[] = [];
  const text = JSON.stringify(a.events);
  const summarised = SUMMARY.test(text) && AGENTS_LINE.test(text.replaceAll("\\n", "\n"));
  const placed = (a.agentsDuring ?? []).includes(AGENT_FILE);
  const left = (a.agentsAfter ?? []).length > 0;
  const launched = a.events.some((e) => JSON.stringify(e).includes('"subagent_type":"lo-anthropics-code-reviewer"'));
  if (!placed) notes.push("agent file was not in <claude>/agents during the session");
  if (!summarised) notes.push("activation summary with the Agents line never reached the model");
  if (left) notes.push(`agent files left after the session: ${a.agentsAfter!.join(", ")}`);
  return { verdict: notes.length ? "no-go" : "go", notes, numbers: { placed, summarised, launched, left } };
}

export const slice2: Spike = {
  id: "E2E-slice2",
  async prepare() {
    await mkdir(DIST, { recursive: true });
    const out = join(DIST, outName("loadout", hostTarget()));
    await compile(LOADOUT_ENTRY, out);
    return { probe: out, numbers: {} };
  },
  async runOnce({ sb, probe, token }) {
    await setup(sb, probe, true);
    const a = await session(sb, token, "a", [TURN, "thanks"]);
    const o = judgeSlice2(a.ev);
    return { ...o, notes: [...o.notes, ...a.notes], numbers: { ...o.numbers, settled: a.settled, costUsd: a.cost } };
  },
};
