import type { IntentPlan, Registry } from "../types";
import { ruleTier } from "./expand";

// Benchmarks: splitting small work costs about 2.4x one model, so a plan becomes a run only from this score.
export const SPLIT_MIN = 4;
const WEIGHT = { S: 1, M: 3, L: 8 } as const;
const GOAL_WORDS = 20; // IntentPlanSchema's goal limit

// Work that would move to subagents: a big run's first architecture phase stays on the main agent (buildRun).
export function splitScore(plan: IntentPlan): number {
  const big = plan.tier === "big" || ruleTier(plan) === "big";
  return plan.phases.filter((p, i) => !(big && i === 0 && p.kind === "architecture")).reduce((n, p) => n + WEIGHT[p.size], 0);
}

// One main-thread task phase that does the work of every phase. `keep` (forced or pinned ids) never counts against the cap.
export function collapsePlan(plan: IntentPlan, reg: Registry, keep: string[] = []): IntentPlan {
  const size = plan.phases.reduce<"S" | "M" | "L">((m, p) => (WEIGHT[p.size] > WEIGHT[m] ? p.size : m), "S");
  const goal = plan.phases.map((p) => p.goal.trim()).join("; ").split(/\s+/).filter(Boolean).slice(0, GOAL_WORDS).join(" ");
  // Skills and pieces keep the one-phase cap of 3 (first in order); other item types all stay.
  let room = 3;
  const items = [...new Set(plan.phases.flatMap((p) => p.items))].filter((id) => keep.includes(id) || !["skill", "piece"].includes(reg.items.get(id)?.type ?? "") || room-- > 0);
  return { ...plan, tier: "small", phases: [{ key: "p1", kind: "task", goal, size, items, depends_on: [] }] };
}
