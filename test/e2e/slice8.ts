import { cp, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { compile, DIST, hostTarget, LOADOUT_ENTRY, outName } from "../../scripts/build";
import { BOOTSTRAP } from "../../src/core/hooks/session";
import { install, type Run } from "../../src/core/install/install";
import { realOs } from "../../src/platform/paths";
import { runToEnd } from "../../src/platform/spawn";
import { claudeBin, gitProject, sandboxEnv, seedOnboarding } from "../spikes/harness/sandbox";
import type { RunOutcome, Spike } from "../spikes/harness/spike";
import { type SessionEvidence, SKILLS, judgeSlice1, session, TURN_A } from "./slice1";

const ROOT = join(import.meta.dir, "..", "..");
const UTILS = 'import re\n\n\ndef slugify(text: str) -> str:\n    """Lowercase text and join its words with hyphens."""\n    return re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")\n';
type Rec = Record<string, unknown>;

// Slice 8 adds to slice 7: the SessionStart bootstrap line reached the model; a user-only slash command ran (reported only, V7).
export function judgeSlice8(a: SessionEvidence): RunOutcome {
  const base = judgeSlice1(a);
  const notes = [...base.notes];
  const starts = a.events.filter((e) => e.type === "system" && e.subtype === "hook_response" && e.hook_event === "SessionStart");
  const bootstrap = starts.some((e) => String(e.output ?? "").includes(BOOTSTRAP.slice(0, 40)));
  if (!bootstrap) notes.push("SessionStart bootstrap line never came out of the hook");
  const whyCalled = a.mcpCalls.some((c) => c.name === "mcp__loadout__loadout_why");
  const afterEnd = a.linksAfter.length === 0;
  return { verdict: notes.length ? "no-go" : "go", notes, numbers: { ...base.numbers, bootstrap, whyCalled, linksReleased: afterEnd } };
}

async function statuslineMs(bin: string, env: Record<string, string>, n = 15): Promise<{ p50: number; max: number; out: string }> {
  const ts: number[] = [];
  let out = "";
  for (let i = 0; i < n; i++) {
    const t0 = performance.now();
    const r = await runToEnd(bin, ["statusline"], { os: realOs(), env, input: JSON.stringify({ session_id: "sess-00000000", context_window: { used_percentage: 40 } }) });
    ts.push(performance.now() - t0);
    out = r.stdout.trim();
  }
  ts.sort((x, y) => x - y);
  return { p50: Math.round(ts[Math.floor(n / 2)]!), max: Math.round(ts[n - 1]!), out };
}

export const slice8: Spike = {
  id: "E2E-slice8",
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
    await install({ os, run, statusline: true, gateway: { command: probe, args: ["gateway"] } });
    await seedOnboarding(sb);
    const sl = await statuslineMs(probe, { ...senv, LOADOUT_HOME: home, CLAUDE_CONFIG_DIR: sb.cfg });
    const a = await session(sb, token, "a", [TURN_A, "thanks", "/loadout-why"]);
    const o = judgeSlice8(a.ev);
    const notes = [...o.notes, ...a.notes];
    if (!sl.out.startsWith("lo")) notes.push(`status line printed "${sl.out}"`);
    return { ...o, verdict: notes.length ? "no-go" : "go", notes, numbers: { ...o.numbers, statuslineMs: sl, settled: a.settled, costUsd: a.cost } as Rec };
  },
};
