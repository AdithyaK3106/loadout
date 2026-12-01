import type { RunOutcome, Spike } from "../spikes/harness/spike";
import { SAMPLES, walk, walkthrough } from "./walkthrough";

// Does a real main agent launch a parallel pair together? Design: docs/superpowers/specs/2026-11-30-parallel-phases-design.md
// Run: LOADOUT_CLAUDE_PIN=<version> CLAUDE_CODE_OAUTH_TOKEN=... COST_CAP_USD=1.5 bun run spike E2E-parallel --capture
type Rec = Record<string, any>;

// Per Agent launch of a phase: which main-agent message made it, and whether it started before any earlier one returned.
export function launches(events: Rec[]): Rec[] {
  const open = new Set<string>();
  const out: Rec[] = [];
  for (const e of events) {
    if (e.parent_tool_use_id != null) continue;
    for (const b of Array.isArray(e.message?.content) ? (e.message.content as Rec[]) : []) {
      if (b.type === "tool_result") open.delete(b.tool_use_id);
      const type = String(b.input?.subagent_type ?? "");
      if (b.type !== "tool_use" || !type.startsWith("lo-phase-")) continue;
      out.push({ phase: type.slice("lo-phase-".length), message: e.message.id, alongside: open.size });
      open.add(b.id);
    }
  }
  return out;
}

// The question the paid run answers: were tests and bug hunt asked for in one message? (`alongside` only means something for waited-for launches.)
export const paired = (l: Rec[]): boolean => l.some((a) => a.phase === "tests" && l.some((b) => b.phase === "bughunt" && b.message === a.message));

export const parallel: Spike = {
  id: "E2E-parallel",
  prepare: walkthrough.prepare,
  async runOnce({ sb, probe, token }): Promise<RunOutcome> {
    const base = SAMPLES.python!;
    const task = `${base.task} The bug hunt does not wait for the tests: both start from the finished code.`;
    let l: Rec[] = [];
    const r = await walk(sb, probe, token, "parallel", { ...base, task }, "+split +fast", (events, run) => ({
      groups: run?.phases.map((p: Rec) => `${p.key}:${p.kind}:${p.parallel_group ?? "-"}:${p.depends_on.join(",")}`),
      launches: (l = launches(events)),
    }));
    return paired(l) ? r : { ...r, verdict: "no-go", notes: [...r.notes, "tests and bug hunt were not launched together"] };
  },
};
