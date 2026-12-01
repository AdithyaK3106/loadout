import { tokens } from "../smartskip";
import type { IntentPlan, Registry } from "../types";

export function fallbackPlan(prompt: string, reg: Registry): IntentPlan {
  const padded = ` ${tokens(prompt).join(" ")} `;
  const scored: [string, number][] = [];
  for (const it of reg.items.values()) {
    if (it.type !== "skill" && it.type !== "piece" && it.type !== "agent") continue;
    const hits = [...new Set([...it.triggers, ...it.aliases].map((t) => ` ${tokens(t).join(" ")} `))].filter(
      (t) => t.trim() && padded.includes(t),
    ).length;
    if (hits) scored.push([it.id, hits]);
  }
  scored.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const items = scored.slice(0, 3).map(([id]) => id);
  return {
    tier: "small",
    phases: [{ key: "p1", kind: "task", goal: "handle the request", size: "S", items, depends_on: [] }],
    risk: [],
    reasons: Object.fromEntries(items.map((id) => [id, "keyword fallback"])),
    confidence: 0.5,
  };
}
