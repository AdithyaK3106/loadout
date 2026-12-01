import { join } from "node:path";
import { runToEnd } from "../../src/platform/spawn";

export const TUI_RESERVE_USD = 0.15; // S4 and S14 tmux arms spend outside the stream budget (research A3)
const MIN_USD = 0.01;
const PASS = ["CLAUDE_CODE_OAUTH_TOKEN", "LOADOUT_CLAUDE_BIN", "CLAUDE_CODE_GIT_BASH_PATH", "RUNNER_TEMP"]; // D-01: named list only

// D-03: fail closed. A set but unusable value is an error, never the default.
export function capFromEnv(env: Record<string, string | undefined>): number {
  const raw = env.COST_CAP_USD;
  if (raw === undefined) throw new Error("COST_CAP_USD is not set (billed runs need an explicit cap)");
  const n = raw.trim() === "" ? NaN : Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`COST_CAP_USD=${JSON.stringify(raw)} is not a positive finite number`);
  return n;
}

export const nextCap = (total: number, spent: number): number => total - spent;

export type ChildResult = { code: number; cost?: number; output: string };
export type Child = (id: string, remaining: number) => Promise<ChildResult>;

export async function defaultChild(id: string, remaining: number): Promise<ChildResult> {
  const env: Record<string, string> = { COST_CAP_USD: remaining.toFixed(4) };
  for (const k of PASS) if (process.env[k]) env[k] = process.env[k]!;
  const r = await runToEnd(process.execPath, [join(import.meta.dir, "run.ts"), id], { env });
  process.stdout.write(r.stdout);
  process.stderr.write(r.stderr);
  const m = [...r.stdout.matchAll(/^spike-cost-usd (\S+)$/gm)].pop();
  return { code: r.code ?? 1, cost: m ? Number(m[1]) : undefined, output: r.stdout + r.stderr };
}

const HARD: [RegExp, string][] = [
  [/guard: real Claude Code config changed/, "guard tripped"],
  [/S11 is \S+\. Stop: build no fallback/, "S11 not go, D19"],
];

export async function runSpikes(ids: string[], total: number, child: Child = defaultChild): Promise<number> {
  let remaining = ids.some((i) => i === "S4" || i === "S14") ? total - TUI_RESERVE_USD : total;
  let bad = false;
  const pending: string[] = [];
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i]!;
    if (remaining < MIN_USD) {
      pending.push(id);
      continue;
    }
    const r = await child(id, remaining);
    const cost = r.cost !== undefined && Number.isFinite(r.cost) ? Math.min(Math.max(r.cost, 0), remaining) : remaining; // unreported: charge it all
    remaining = nextCap(remaining, cost);
    console.log(`${id} exit ${r.code} cost $${cost.toFixed(4)}`);
    if (r.code !== 0) bad = true;
    const hard = HARD.find(([re]) => re.test(r.output));
    if (hard) {
      console.log(`HARD STOP (${hard[1]}); not run: ${[...pending, ...ids.slice(i + 1)].join(", ") || "none"}`);
      return 3;
    }
  }
  if (pending.length) {
    console.log(`PENDING (cost cap reached): ${pending.join(", ")}`);
    return 1;
  }
  return bad ? 1 : 0;
}

if (import.meta.main) {
  const ids = process.argv.slice(2);
  if (!ids.length || ids.some((i) => !/^S\d+$/.test(i))) {
    console.error("usage: bun run test/spikes/ci.ts S# [S# ...]");
    process.exit(2);
  }
  process.exit(await runSpikes(ids, capFromEnv(process.env)));
}
