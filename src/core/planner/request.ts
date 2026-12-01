import { tokens } from "../smartskip";
import type { Registry, RegistryItem } from "../types";

// §8.4.4 loadout_request: a keyword match of what the model says it needs against the registry. No model call, no free text goes back.
export interface Candidate { id: string; score: number; why: string }

const TYPES = new Set(["skill", "piece", "agent", "mcp"]);
const STOP = new Set(["a", "an", "the", "to", "of", "for", "and", "or", "with", "in", "on", "i", "need", "needs", "want", "please", "use", "some", "this", "that", "it"]);

// Plurals and a trailing -ing/-ed fold to one form so "tests" meets "test" and "debugging" meets "debug".
const stem = (w: string) => (w.length > 5 && /(ing|ed)$/.test(w) ? w.replace(/(ing|ed)$/, "") : w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w);

export function rank(need: string, reg: Registry, skip: Set<string>): Candidate[] {
  const words = [...new Set(tokens(need).filter((w) => w.length > 1 && !STOP.has(w)).map(stem))];
  if (!words.length) return [];
  const out: Candidate[] = [];
  for (const it of reg.items.values()) {
    if (!TYPES.has(it.type) || skip.has(it.id)) continue;
    const field = (xs: string[], weight: number) => xs.flatMap((x) => tokens(x)).map((t) => [t, weight] as const);
    const bag = [...field(it.triggers, 3), ...field(it.aliases, 3), ...field(it.tags, 2), ...tokens(it.summary).map((t) => [t, 1] as const), ...tokens(it.name).map((t) => [t, 2] as const)].map(([t, w]) => [stem(t), w] as const);
    let score = 0;
    const hit = new Set<string>();
    for (const w of words) {
      const best = Math.max(0, ...bag.filter(([t]) => t === w).map(([, wt]) => wt));
      if (best) {
        score += best;
        hit.add(w);
      }
    }
    if (score) out.push({ id: it.id, score, why: [...hit].slice(0, 4).join(", ") });
  }
  return out.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
}

// One clear winner activates; anything unsure is returned as candidates for the model to choose from.
export function clearWinner(c: Candidate[]): Candidate | undefined {
  const [a, b] = c;
  return a && a.score >= 3 && (!b || a.score >= b.score * 1.5) ? a : undefined;
}

export const describeItem = (it: RegistryItem) => it.summary.replace(/[\u0000-\u001f\u007f]+/g, " ").slice(0, 100);
