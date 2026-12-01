import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { compile, DIST, hostTarget, LOADOUT_ENTRY, outName } from "../../scripts/build";
import type { RunOutcome, Spike } from "../spikes/harness/spike";
import { type SessionEvidence, session, setup } from "./slice1";

export const TURN = "Add a pytest test for slugify in utils.py. Keep the change as small as possible.";
const SUMMARY = /\[loadout\] Plan \S+ applied/;
const MODE_LINE = /Modes on: [a-z]+ — /;

// Pass rule (spec M5): the summary with a mode line reached the model. The scout picking the mode is part of the test.
export function judgeSlice3(a: SessionEvidence): RunOutcome {
  const text = JSON.stringify(a.events).replaceAll("\\n", "\n");
  const summarised = SUMMARY.test(text);
  const modeLine = MODE_LINE.exec(text)?.[0] ?? null;
  const notes: string[] = [];
  if (!summarised) notes.push("activation summary never reached the model");
  else if (!modeLine) notes.push("summary had no Modes on line (the scout did not pick a mode)");
  return { verdict: notes.length ? "no-go" : "go", notes, numbers: { summarised, modeLine } };
}

export const slice3: Spike = {
  id: "E2E-slice3",
  async prepare() {
    await mkdir(DIST, { recursive: true });
    const out = join(DIST, outName("loadout", hostTarget()));
    await compile(LOADOUT_ENTRY, out);
    return { probe: out, numbers: {} };
  },
  async runOnce({ sb, probe, token }) {
    await setup(sb, probe, false, ["ponytail.md", "caveman.md"]);
    const a = await session(sb, token, "a", [TURN, "thanks"]);
    const o = judgeSlice3(a.ev);
    return { ...o, notes: [...o.notes, ...a.notes], numbers: { ...o.numbers, settled: a.settled, costUsd: a.cost } };
  },
};
