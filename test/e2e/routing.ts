import { cp, mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { compile, DIST, hostTarget, LOADOUT_ENTRY, outName } from "../../scripts/build";
import { CasesSchema, score } from "../../src/core/eval/routing";
import { realOs } from "../../src/platform/paths";
import { runToEnd } from "../../src/platform/spawn";
import { claudeBin, gitProject, sandboxEnv, seedOnboarding } from "../spikes/harness/sandbox";
import type { RunOutcome, Spike } from "../spikes/harness/spike";
import { session } from "./slice1";

const ROOT = join(import.meta.dir, "..", "..");
type Rec = Record<string, unknown>;
const obj = (v: unknown): Rec => (v && typeof v === "object" ? (v as Rec) : {});
const PLAN_SUBMIT = "mcp__loadout__loadout_plan_submit";

// The scout's picks for a session: the first phase's items (skills, pieces, agents), kept apart from the modes it turned on.
export function picksOf(mcpCalls: Rec[]): { items: string[]; modes: string[]; accepted: boolean } | undefined {
  const call = mcpCalls.find((c) => c.name === PLAN_SUBMIT);
  if (!call) return undefined;
  let plan = obj(obj(call.input).plan);
  const raw = obj(call.input).plan;
  if (typeof raw === "string") try { plan = obj(JSON.parse(raw)); } catch {}
  const phases = Array.isArray(plan.phases) ? (plan.phases as Rec[]) : [];
  const items = Array.isArray(phases[0]?.items) ? (phases[0]!.items as unknown[]).filter((x): x is string => typeof x === "string") : [];
  const modes = Object.entries(obj(plan.modes)).filter(([, v]) => v === "on").map(([k]) => k);
  const res = typeof call.result === "string" ? call.result : JSON.stringify(call.result ?? "");
  return { items, modes, accepted: res.includes("plan_id") && !res.includes("LO-101") };
}

export const routing: Spike = {
  id: "E2E-routing",
  async prepare() {
    await mkdir(DIST, { recursive: true });
    const out = join(DIST, outName("loadout", hostTarget()));
    await compile(LOADOUT_ENTRY, out);
    return { probe: out, numbers: {} };
  },
  // One sandbox, every routed case in turn: install from the binary, sync the real pinned skills, then ask the scout.
  async runOnce({ sb, probe, token }) {
    const home = join(sb.home, "loadout");
    await gitProject(sb);
    const env = { ...sandboxEnv(sb, process.platform), LOADOUT_HOME: home, CLAUDE_CONFIG_DIR: sb.cfg, LOADOUT_CLAUDE_BIN: claudeBin(realOs()), LOADOUT_ASSETS: "", LOADOUT_REGISTRY_DIR: "", LOADOUT_LEXICON_FILE: "" };
    // ROUTING_USER_ITEMS=<a loadout home>: add its migrated skills, so the eval sees the index a real user's scout sees.
    const mine = process.env.ROUTING_USER_ITEMS;
    if (mine) {
      await cp(join(mine, "registry", "user-items"), join(home, "registry", "user-items"), { recursive: true });
      for (const d of await readdir(join(mine, "library"))) if (d.startsWith("plugin__")) await cp(join(mine, "library", d), join(home, "library", d), { recursive: true });
    }
    for (const args of [["install"], ["library", "sync"], ["registry", "build"]]) {
      const r = await runToEnd(probe, args, { os: { ...realOs(), cwd: sb.project, env }, env });
      if (r.code !== 0) return { verdict: "no-go", notes: [`${args.join(" ")} failed: ${(r.stderr || r.stdout).slice(0, 300)}`], numbers: {} };
    }
    await writeFile(join(home, "config.yaml"), "routing:\n  default: auto\n"); // the eval measures automatic routing (DOGFOOD #57)
    await seedOnboarding(sb);
    const cases = CasesSchema.parse(await Bun.file(join(ROOT, "evals", "routing.json")).json()).cases.filter((c) => c.route);
    const rows: { prompt: string; expect: string[]; picked: string[]; modes: string[]; accepted: boolean; cost: number }[] = [];
    const failed: string[] = [];
    for (const [i, c] of cases.entries()) {
      try {
        const a = await session(sb, token, `c${i}`, [c.prompt], 0.04);
        const p = picksOf(a.ev.mcpCalls);
        if (!p) failed.push(`no plan: ${c.prompt}`);
        else rows.push({ prompt: c.prompt, expect: c.expect, picked: p.items, modes: p.modes, accepted: p.accepted, cost: a.cost });
      } catch (e) {
        failed.push(`${c.prompt}: ${(e as Error).message.slice(0, 80)}`);
      }
    }
    const s = score(rows);
    const cost = rows.reduce((t, r) => t + r.cost, 0);
    await writeFile(join(ROOT, "evals", "routing-live.json"), `${JSON.stringify({ date: new Date().toISOString().slice(0, 10), model: "haiku", userItems: !!mine, ...s, rows, failed }, null, 1)}\n`);
    const notes = [`precision ${s.precision.toFixed(2)}, recall ${s.recall.toFixed(2)} over ${rows.length} cases`, ...failed.slice(0, 5)];
    return { verdict: s.precision >= 0.8 && s.recall >= 0.85 && !failed.length ? "go" : "no-go", notes, numbers: { precision: s.precision, recall: s.recall, cases: rows.length, failed: failed.length, costUsd: cost } };
  },
};
