import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { compile, DIST, hostTarget, LOADOUT_ENTRY, outName } from "../../scripts/build";
import { realOs } from "../../src/platform/paths";
import { runToEnd } from "../../src/platform/spawn";
import { claudeBin, gitProject, sandboxEnv, seedOnboarding } from "../spikes/harness/sandbox";
import type { RunOutcome, Spike } from "../spikes/harness/spike";
import { type SessionEvidence, judgeSlice1, session, TURN_A } from "./slice1";

const UTILS = 'import re\n\n\ndef slugify(text: str) -> str:\n    """Lowercase text and join its words with hyphens."""\n    return re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")\n';

// Slice 17, the whole v0.1 path on a clean machine: the compiled binary alone (embedded registry), `install`, `library sync` over the network,
// `registry build`, then a real session that routes and activates a real, pinned skill.
export function judgeSlice17(a: SessionEvidence, steps: { name: string; code: number | null }[]): RunOutcome {
  const base = judgeSlice1(a);
  const notes = [...base.notes];
  for (const s of steps) if (s.code !== 0) notes.push(`${s.name} exited ${s.code}`);
  return { verdict: notes.length ? "no-go" : "go", notes, numbers: { ...base.numbers, steps: steps.map((s) => `${s.name}:${s.code}`) } };
}

export const slice17: Spike = {
  id: "E2E-slice17",
  async prepare() {
    await mkdir(DIST, { recursive: true });
    const out = join(DIST, outName("loadout", hostTarget()));
    await compile(LOADOUT_ENTRY, out);
    return { probe: out, numbers: {} };
  },
  async runOnce({ sb, probe, token }) {
    const home = join(sb.home, "loadout");
    await writeFile(join(sb.project, "utils.py"), UTILS);
    await gitProject(sb);
    const os = { ...realOs(), cwd: sb.project };
    const env = { ...sandboxEnv(sb, os.platform), LOADOUT_HOME: home, CLAUDE_CONFIG_DIR: sb.cfg, LOADOUT_CLAUDE_BIN: claudeBin(realOs()), LOADOUT_ASSETS: "", LOADOUT_REGISTRY_DIR: "", LOADOUT_LEXICON_FILE: "" };
    const steps: { name: string; code: number | null }[] = [];
    for (const args of [["install"], ["library", "sync"], ["registry", "build"]]) {
      const r = await runToEnd(probe, args, { os: { ...os, env }, env });
      steps.push({ name: args.join(" "), code: r.code });
      if (r.code !== 0) return { verdict: "no-go", notes: [`${args.join(" ")} failed: ${(r.stderr || r.stdout).slice(0, 300)}`], numbers: { steps: steps.map((s) => `${s.name}:${s.code}`) } };
    }
    await writeFile(join(home, "config.yaml"), "routing:\n  default: auto\n"); // this slice exercises routing (DOGFOOD #57)
    await seedOnboarding(sb);
    const a = await session(sb, token, "a", [TURN_A, "thanks"]);
    const o = judgeSlice17(a.ev, steps);
    return { ...o, notes: [...o.notes, ...a.notes], numbers: { ...o.numbers, settled: a.settled, costUsd: a.cost } };
  },
};
