import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { compile, DIST, hostTarget, LOADOUT_ENTRY, outName } from "../../scripts/build";
import type { RunOutcome, Spike } from "../spikes/harness/spike";
import { session, setup } from "./slice1";
import { TURN } from "./slice10";
import { type Ev, readEvents } from "./slice28";

// Pass rule (spec): with the strict profile forced and a test runner present, the guards do not break a real run: it completes,
// a phase was bound, and every denial is one of the two guard reasons. The numbers say how often each guard fired.
export function judgeSlice29(events: Ev[], run: { status: string } | null): RunOutcome {
  const notes: string[] = [];
  const guards = events.filter((e) => e.kind === "guard" && e.data.phase !== undefined);
  const reasons = guards.map((g) => String(g.data.reason));
  const testFirst = reasons.filter((r) => r.includes("test-first")).length;
  const area = reasons.filter((r) => /write area|outside the project|\.git folder|off limits|released after/.test(r)).length;
  if (!events.some((e) => e.kind === "phase" && e.data.status === "bound")) notes.push("no phase was bound");
  if (!run) notes.push("no run.json");
  else if (run.status !== "completed") notes.push(`the run ended ${run.status}`);
  if (reasons.length - testFirst - area > 0) notes.push("a guard denial with an unexpected reason");
  return { verdict: notes.length ? "no-go" : "go", notes, numbers: { testFirstBlocks: testFirst, areaBlocks: area, red: events.some((e) => e.kind === "phase" && e.data.status === "red") } };
}

export const slice29: Spike = {
  id: "E2E-slice29",
  async prepare() {
    await mkdir(DIST, { recursive: true });
    const out = join(DIST, outName("loadout", hostTarget()));
    await compile(LOADOUT_ENTRY, out);
    return { probe: out, numbers: {} };
  },
  async runOnce({ sb, probe, token }) {
    await setup(sb, probe, false, []);
    await Bun.write(join(sb.project, "pyproject.toml"), "[tool.pytest.ini_options]\ntestpaths = [\".\"]\n");
    const a = await session(sb, token, "a", [`+strict ${TURN}`], 0.9);
    const runs = join(sb.project, ".loadout", "runs");
    const dir = (await Array.fromAsync(new Bun.Glob("*/run.json").scan(runs)))[0];
    const run = dir ? (JSON.parse(await readFile(join(runs, dir), "utf8")) as { status: string }) : null;
    const o = judgeSlice29(await readEvents(join(sb.home, "loadout")), run);
    return { ...o, notes: [...o.notes, ...a.notes], numbers: { ...o.numbers, settled: a.settled, costUsd: a.cost } };
  },
};
