import { cp, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { compile, DIST, hostTarget, LOADOUT_ENTRY, outName } from "../../scripts/build";
import { install, type Run } from "../../src/core/install/install";
import { realOs } from "../../src/platform/paths";
import { runToEnd } from "../../src/platform/spawn";
import { claudeBin, gitProject, sandboxEnv, seedOnboarding } from "../spikes/harness/sandbox";
import type { Spike } from "../spikes/harness/spike";
import { SKILLS, judgeSlice1, session, TURN_A } from "./slice1";

const ROOT = join(import.meta.dir, "..", "..");
const UTILS = 'import re\n\n\ndef slugify(text: str) -> str:\n    """Lowercase text and join its words with hyphens."""\n    return re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")\n';

// Slice 7: the same route-and-activate loop as slice 1, but the sandbox is set up by `loadout install`
// (hooks, MCP registration, scout agent, registry and lock) instead of by hand.
export const slice7: Spike = {
  id: "E2E-slice7",
  async prepare() {
    await mkdir(DIST, { recursive: true });
    const out = join(DIST, outName("loadout", hostTarget()));
    await compile(LOADOUT_ENTRY, out);
    return { probe: out, numbers: {} };
  },
  async runOnce({ sb, probe, token }) {
    const home = join(sb.home, "loadout");
    for (const s of SKILLS) await cp(join(ROOT, "test", "fixtures", "library", s), join(home, "library", s), { recursive: true });
    await writeFile(join(sb.project, "utils.py"), UTILS);
    await gitProject(sb);
    const os = { ...realOs(), env: { ...process.env, LOADOUT_HOME: home, CLAUDE_CONFIG_DIR: sb.cfg }, cwd: sb.project };
    const senv = sandboxEnv(sb, os.platform);
    const run: Run = (args) => runToEnd(claudeBin(os), args, { os: { ...os, cwd: sb.project }, env: senv });
    const lines = await install({ os, run, gateway: { command: probe, args: ["gateway"] } });
    await seedOnboarding(sb);
    const a = await session(sb, token, "a", [TURN_A, "thanks"]);
    const o = judgeSlice1(a.ev);
    return { ...o, notes: [...o.notes, ...a.notes], numbers: { ...o.numbers, installSteps: lines.length, settled: a.settled, costUsd: a.cost } };
  },
};
