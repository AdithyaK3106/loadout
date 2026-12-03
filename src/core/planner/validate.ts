import { IntentPlanSchema, type IntentPlan, type Registry } from "../types";

type Detail = { path: string; message: string };
export type Validated = { ok: true; plan: IntentPlan } | { ok: false; details: Detail[] };

// The schema checks fields only; every cross-field rule lives here.
export function validatePlan(input: unknown, reg: Registry): Validated {
  const parsed = IntentPlanSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, details: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })) };
  }
  const plan = parsed.data;
  const details: Detail[] = [];
  const bad = (path: string, message: string) => details.push({ path, message });
  const seen = new Set<string>();

  if (plan.tier === "small") {
    if (plan.phases.length !== 1) bad("phases", "small tier needs exactly one phase");
    else if (plan.phases[0].kind !== "task") bad("phases.0.kind", "small tier phase must be kind task");
  }
  else if (plan.phases.length < 1) bad("phases", `${plan.tier} tier needs at least one phase`);
  for (const [id, v] of Object.entries(plan.modes ?? {})) if (v === "on" && !reg.items.has(id)) bad(`modes.${id}`, `${id} is not a registry mode`);
  plan.phases.forEach((ph, pi) => {
    if (seen.has(ph.key)) bad(`phases.${pi}.key`, `duplicate key ${ph.key}`);
    ph.depends_on.forEach((d, di) => {
      if (!seen.has(d)) bad(`phases.${pi}.depends_on.${di}`, `${d} is not an earlier phase key`);
    });
    seen.add(ph.key);
    let skills = 0;
    let pieces = 0;
    ph.items.forEach((id, ii) => {
      const item = reg.items.get(id);
      if (!item) return bad(`phases.${pi}.items.${ii}`, `unknown item ${id}`);
      if (item.type === "skill") skills++;
      else if (item.type === "piece") pieces++;
    });
    if (skills > 3 || pieces > 2) bad(`phases.${pi}.items`, `max 3 skills + 2 pieces (got ${skills} + ${pieces})`);
  });
  return details.length ? { ok: false, details } : { ok: true, plan };
}
