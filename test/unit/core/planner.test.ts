import { describe, expect, test } from "bun:test";
import path from "node:path";
import { loadRegistry } from "../../../src/core/registry/load";
import { expandPlan, ruleTier } from "../../../src/core/planner/expand";
import { fallbackPlan } from "../../../src/core/planner/fallback";
import { collapsePlan, splitScore, SPLIT_MIN } from "../../../src/core/planner/split";
import { validatePlan } from "../../../src/core/planner/validate";
import type { IntentPlan, Registry, RegistryItem } from "../../../src/core/types";

const reg = await loadRegistry(path.resolve(import.meta.dir, "../../../registry/items"));
const T = "engineering/testing-strategy";
const ph = (key: string, kind = "task", items: string[] = [], depends_on: string[] = []) => ({ key, kind, goal: "do it", size: "S", items, depends_on });
const plan = (phases: unknown[], extra: Record<string, unknown> = {}) =>
  ({ tier: "small", phases, risk: [], reasons: {}, confidence: 0.9, ...extra });
const paths = (r: ReturnType<typeof validatePlan>) => (r.ok ? [] : r.details.map((d) => d.path));

// Synthetic registry: many skills and pieces to hit the cap.
const mk = (id: string, type: "skill" | "piece") => [id, { id, type } as RegistryItem] as const;
const big: Registry = {
  ...reg,
  items: new Map([...Array.from({ length: 4 }, (_, i) => mk(`s/${i}`, "skill")), ...Array.from({ length: 3 }, (_, i) => mk(`p/${i}`, "piece"))]),
};

describe("validatePlan", () => {
  test("valid small plan ok", () => {
    const r = validatePlan(plan([ph("p1", "task", [T])]), reg);
    expect(r.ok).toBe(true);
  });
  test("schema failure reports path", () => {
    expect(paths(validatePlan(plan([ph("p1")], { confidence: 2 }), reg))).toContain("confidence");
  });
  test("unknown id", () => {
    expect(paths(validatePlan(plan([ph("p1", "task", ["nope/x"])]), reg))).toEqual(["phases.0.items.0"]);
  });
  test("4 skills in one phase", () => {
    const ids = ["s/0", "s/1", "s/2", "s/3"];
    expect(paths(validatePlan(plan([ph("p1", "task", ids)]), big))).toEqual(["phases.0.items"]);
  });
  test("3 skills + 3 pieces", () => {
    const ids = ["s/0", "s/1", "s/2", "p/0", "p/1", "p/2"];
    expect(paths(validatePlan(plan([ph("p1", "task", ids)]), big))).toEqual(["phases.0.items"]);
  });
  test("3 skills + 2 pieces ok", () => {
    const ids = ["s/0", "s/1", "s/2", "p/0", "p/1"];
    expect(validatePlan(plan([ph("p1", "task", ids)]), big).ok).toBe(true);
  });
  test("duplicate key", () => {
    const r = validatePlan(plan([ph("p1"), ph("p1")], { tier: "medium" }), reg);
    expect(paths(r)).toEqual(["phases.1.key"]);
  });
  test("forward depends_on", () => {
    const r = validatePlan(plan([ph("p1", "code", [], ["p2"]), ph("p2", "tests")], { tier: "medium" }), reg);
    expect(paths(r)).toEqual(["phases.0.depends_on.0"]);
  });
  test("small with 2 phases", () => {
    expect(paths(validatePlan(plan([ph("p1"), ph("p2")]), reg))).toEqual(["phases"]);
  });
  test("small with non-task phase", () => {
    expect(paths(validatePlan(plan([ph("p1", "code")]), reg))).toEqual(["phases.0.kind"]);
  });
});

describe("ruleTier / expandPlan", () => {
  const p = (phases: unknown[], extra = {}) => plan(phases, extra) as unknown as IntentPlan;
  test("code+tests medium", () => expect(ruleTier(p([ph("p1", "code"), ph("p2", "tests")]))).toBe("medium"));
  test("3 phases big", () => expect(ruleTier(p([ph("p1", "code"), ph("p2", "tests"), ph("p3", "fix")]))).toBe("big"));
  test("architecture+report big", () => expect(ruleTier(p([ph("p1", "architecture"), ph("p2", "report")]))).toBe("big"));
  test("1 phase small", () => expect(ruleTier(p([ph("p1")]))).toBe("small"));
  test("scout big beats rule medium", () => {
    const r = expandPlan(p([ph("p1", "code", [T]), ph("p2", "tests")], { tier: "big" }), reg);
    expect(r.tier).toBe("big");
    expect(r.skills).toEqual([T]);
    expect(r.warnings).toContain("tier big runs as its first phase only (slice 1)");
  });
  test("rule beats scout small", () => {
    expect(expandPlan(p([ph("p1", "code"), ph("p2", "tests")]), reg).tier).toBe("medium");
  });
  test("small has no tier warning", () => expect(expandPlan(p([ph("p1", "task", [T])]), reg).warnings).toEqual([]));
  test("low confidence drops skills", () => {
    const r = expandPlan(p([ph("p1", "task", [T])], { confidence: 0.4 }), reg);
    expect(r.skills).toEqual([]);
    expect(r.lowConfidence).toBe(true);
  });
  test("skills keep p1 skill+piece only, in order", () => {
    const x: Registry = { ...reg, items: new Map([...reg.items, ...big.items]) };
    const r = expandPlan(p([ph("p1", "task", ["p/0", "s/0", "upstash/context7"])]), x);
    expect(r.skills).toEqual(["p/0", "s/0"]);
  });
});

describe("fallbackPlan", () => {
  test("pytest prompt picks testing skill", () => {
    const f = fallbackPlan("add a pytest test", reg);
    expect(f.phases[0].items).toEqual([T]);
    expect(f.reasons[T]).toBe("keyword fallback");
    expect(f.confidence).toBe(0.5);
    expect(validatePlan(f, reg).ok).toBe(true);
  });
  test("no hits", () => expect(fallbackPlan("zzz", reg).phases[0].items).toEqual([]));
});

describe("agents in expandPlan (slice 2)", () => {
  const A = "anthropics/code-reviewer";
  const p = (items: string[], extra = {}) => plan([ph("p1", "task", items)], extra) as unknown as IntentPlan;
  test("agent items go to agents, not skills", () => {
    const r = expandPlan(p([T, A]), reg);
    expect(r.agents).toEqual([A]);
    expect(r.skills).toEqual([T]);
  });
  test("capped at 2", () => {
    const m = new Map(reg.items);
    for (const n of ["a1", "a2", "a3"]) m.set(n, { ...reg.items.get(A)!, id: n });
    expect(expandPlan(p(["a1", "a2", "a3"]), { ...reg, items: m }).agents).toEqual(["a1", "a2"]);
  });
  test("low confidence drops agents", () => expect(expandPlan(p([A], { confidence: 0.4 }), reg).agents).toEqual([]));
});

test("agents over the cap give a warning", () => {
  const A = "anthropics/code-reviewer";
  const m = new Map(reg.items);
  for (const n of ["a1", "a2"]) m.set(n, { ...reg.items.get(A)!, id: n });
  const r = expandPlan(plan([ph("p1", "task", ["a1", "a2", A])]) as unknown as IntentPlan, { ...reg, items: m });
  expect(r.warnings).toContain("only 2 of 3 agents activated (cap 2)");
});

import { applyOverrides, none } from "../../../src/core/overrides";
test("pins add to a plan and stand alone when the scout is not confident", () => {
  const base = { tier: "small" as const, phases: [{ key: "p1", kind: "task" as const, goal: "g", size: "S" as const, items: ["a"], depends_on: [] }], risk: [], reasons: {}, confidence: 0.9 };
  const o = { ...none("x"), pins: ["pin/skill"] };
  expect(applyOverrides(base, o, () => false).phases[0]!.items).toEqual(["a", "pin/skill"]);
  const low = applyOverrides({ ...base, confidence: 0.2 }, o, () => false);
  expect(low.phases[0]!.items).toEqual(["pin/skill"]);
  expect(low.confidence).toBe(0.5);
  expect(applyOverrides({ ...base, confidence: 0.2 }, none("x"), () => false).confidence).toBe(0.2);
});

import { clearWinner, rank } from "../../../src/core/planner/request";
import { loadRegistry as loadReg2 } from "../../../src/core/registry/load";
test("request ranking: weights, skip set, clear winner rule", async () => {
  const reg = await loadReg2("registry/items");
  const c = rank("split this pdf file", reg, new Set());
  expect(c[0]!.id).toBe("anthropics/skills/pdf");
  expect(clearWinner(c)?.id).toBe("anthropics/skills/pdf");
  expect(rank("split this pdf", reg, new Set(["anthropics/skills/pdf"])).find((x) => x.id === "anthropics/skills/pdf")).toBeUndefined();
  expect(rank("the and of", reg, new Set())).toEqual([]);
  expect(clearWinner([{ id: "a", score: 3, why: "" }, { id: "b", score: 3, why: "" }])).toBeUndefined();
});

describe("split gate", () => {
  const sz = (key: string, kind: string, size: string, items: string[] = [], goal = `goal ${key}`) => ({ ...ph(key, kind, items), size, goal });
  test("splitScore counts S=1 M=3 L=8 over subagent phases", () => {
    expect(splitScore(plan([sz("p1", "code", "M"), sz("p2", "tests", "S")], { tier: "medium" }) as IntentPlan)).toBe(4);
    expect(splitScore(plan([sz("p1", "code", "S"), sz("p2", "tests", "S")], { tier: "medium" }) as IntentPlan)).toBe(2);
    expect(splitScore(plan([sz("p1", "architecture", "M"), sz("p2", "code", "S"), sz("p3", "tests", "S")], { tier: "big" }) as IntentPlan)).toBe(2);
    expect(splitScore(plan([sz("p1", "architecture", "L"), sz("p2", "code", "L")], { tier: "big" }) as IntentPlan)).toBe(8);
    expect(SPLIT_MIN).toBe(4);
  });
  test("splitScore uses the tier the plan gets: 3 phases are big even if the scout says medium", () => {
    expect(splitScore(plan([sz("p1", "architecture", "M"), sz("p2", "code", "S"), sz("p3", "tests", "S")], { tier: "medium" }) as IntentPlan)).toBe(2);
  });
  test("collapsePlan makes one task phase with the union of items", () => {
    const p = plan([sz("p1", "code", "M", ["a", "b"], "write it"), sz("p2", "tests", "L", ["b", "c"], "test it")], { tier: "medium", risk: ["auth"], modes: { ponytail: "on" }, reasons: { a: "fits" }, confidence: 0.8 }) as IntentPlan;
    const c = collapsePlan(p, reg);
    expect(c.tier).toBe("small");
    expect(c.phases).toEqual([{ key: "p1", kind: "task", goal: "write it; test it", size: "L", items: ["a", "b", "c"], depends_on: [] }]);
    expect(c).toMatchObject({ risk: ["auth"], modes: { ponytail: "on" }, reasons: { a: "fits" }, confidence: 0.8 });
  });
  test("collapsePlan keeps the first 3 skills or pieces and every other item", () => {
    const r: Registry = { ...reg, items: new Map([...big.items, ["a/1", { id: "a/1", type: "agent" } as RegistryItem], ["m/1", { id: "m/1", type: "mcp" } as RegistryItem]]) };
    const c = collapsePlan(plan([sz("p1", "code", "S", ["s/0", "a/1", "s/1"]), sz("p2", "tests", "S", ["s/2", "m/1", "s/3"])], { tier: "medium" }) as IntentPlan, r);
    expect(c.phases[0]!.items).toEqual(["s/0", "a/1", "s/1", "s/2", "m/1"]);
  });
  test("collapsePlan never cuts a kept (forced or pinned) id", () => {
    const c = collapsePlan(plan([sz("p1", "code", "S", ["s/0", "s/1", "s/2", "s/3"]), sz("p2", "tests", "S", ["p/0"])], { tier: "medium" }) as IntentPlan, big, ["s/3"]);
    expect(c.phases[0]!.items).toEqual(["s/0", "s/1", "s/2", "s/3"]);
  });
  test("collapsePlan cuts the goal to 20 words", () => {
    const long = Array.from({ length: 15 }, (_, i) => `w${i}`).join(" ");
    const c = collapsePlan(plan([sz("p1", "code", "S", [], long), sz("p2", "tests", "S", [], long)], { tier: "medium" }) as IntentPlan, reg);
    expect(c.phases[0]!.goal.split(/\s+/)).toHaveLength(20);
  });
});

test("DOGFOOD #83: a phase key is a plain word: it becomes a file name and part of the launch description", async () => {
  const { loadRegistry: load } = await import("../../../src/core/registry/load");
  const { validatePlan: validate } = await import("../../../src/core/planner/validate");
  const reg = await load("registry/items");
  const plan = (key: string) => ({ tier: "small", phases: [{ key, kind: "task", goal: "g", size: "S", items: [], depends_on: [] }], risk: [], reasons: {}, confidence: 1 });
  for (const k of ["p1", "bug-hunt", "tests_2"]) expect(validate(plan(k), reg).ok).toBe(true);
  for (const k of ["../x", "a/b", "a b", "a\\b", ".", "x".repeat(33)]) expect(validate(plan(k), reg).ok).toBe(false);
});

test("A7: a medium or big plan with no phases is rejected", () => {
  for (const tier of ["medium", "big"]) {
    const r = validatePlan({ tier, phases: [], risk: [], reasons: {} }, reg);
    expect(r.ok, tier).toBe(false);
  }
});
