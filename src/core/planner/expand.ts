import type { IntentPlan, Registry } from "../types";

type Tier = IntentPlan["tier"];
const ORDER: Tier[] = ["small", "medium", "big"];
const HEAVY = new Set(["architecture", "bughunt", "report"]);

export function ruleTier(plan: IntentPlan): Tier {
  const n = plan.phases.length;
  const heavy = plan.phases.filter((p) => HEAVY.has(p.kind)).length;
  if (n >= 3 || heavy >= 2) return "big";
  return n === 2 ? "medium" : "small";
}

// A mode can name phase kinds it must stay off in (registry data, ARCH §7.3).
const suppressed = (reg: Registry, id: string, kind?: string) => !!kind && ((reg.items.get(id)?.activation as { mode?: { suppress_phases?: unknown } }).mode?.suppress_phases as string[] | undefined)?.includes(kind) === true;

export function expandPlan(plan: IntentPlan, reg: Registry) {
  const tier = ORDER[Math.max(ORDER.indexOf(plan.tier), ORDER.indexOf(ruleTier(plan)))];
  const warnings = tier === "small" ? [] : [`tier ${tier} runs as its first phase only (slice 1)`];
  const lowConfidence = plan.confidence < 0.5;
  const skills = lowConfidence
    ? []
    : (plan.phases[0]?.items ?? []).filter((id) => {
        const t = reg.items.get(id)?.type;
        return t === "skill" || t === "piece";
      });
  // Slice 2: at most 2 agents per plan (spec A1).
  const wanted = lowConfidence ? [] : (plan.phases[0]?.items ?? []).filter((id) => reg.items.get(id)?.type === "agent");
  const agents = wanted.slice(0, 2);
  if (wanted.length > agents.length) warnings.push(`only ${agents.length} of ${wanted.length} agents activated (cap 2)`);
  const first = plan.phases[0]?.kind;
  const wantedModes = lowConfidence ? [] : Object.entries(plan.modes ?? {}).filter(([id, v]) => v === "on" && reg.items.get(id)?.type === "mode" && !suppressed(reg, id, first)).map(([id]) => id);
  const modes = wantedModes.slice(0, 2);
  if (wantedModes.length > modes.length) warnings.push(`only ${modes.length} of ${wantedModes.length} modes activated (cap 2)`);
  return { tier, skills, agents, modes, lowConfidence, warnings };
}
