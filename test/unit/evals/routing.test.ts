import { expect, test } from "bun:test";
import { CasesSchema, evalOffline, score } from "../../../src/core/eval/routing";
import { loadLexicon } from "../../../src/core/lexicon";
import { loadRegistry } from "../../../src/core/registry/load";
import { picksOf } from "../../e2e/routing";

test("score is micro-averaged and handles empty sets", () => {
  const s = score([{ expect: ["a", "b"], picked: ["a", "c"] }, { expect: [], picked: [] }]);
  expect(s).toMatchObject({ tp: 1, fp: 1, fn: 1, precision: 0.5, recall: 0.5 });
  expect(score([])).toMatchObject({ precision: 1, recall: 1 });
});

test("the routing cases file is valid, has 60+ cases and only known item ids", async () => {
  const cases = CasesSchema.parse(await Bun.file("evals/routing.json").json()).cases;
  const reg = await loadRegistry("registry/items");
  expect(cases.length).toBeGreaterThanOrEqual(60);
  for (const c of cases) for (const id of c.expect) expect(reg.items.has(id), `${id} in "${c.prompt}"`).toBe(true);
  for (const c of cases.filter((x) => !x.route)) expect(c.expect).toEqual([]);
});

// The free part of the eval, kept as a floor: smart skip must classify the cases and the keyword fallback must stay useful.
test("offline floor: smart skip and the keyword fallback", async () => {
  const cases = CasesSchema.parse(await Bun.file("evals/routing.json").json()).cases;
  const r = evalOffline(cases, await loadRegistry("registry/items"), await loadLexicon("registry/lexicon.yaml"));
  expect(r.skipAccuracy, r.skipWrong.join("\n")).toBeGreaterThanOrEqual(0.95);
  expect(r.fallback.recall).toBeGreaterThanOrEqual(0.85);
  expect(r.fallback.precision).toBeGreaterThanOrEqual(0.65);
});

test("picksOf reads the first phase items and the modes turned on", () => {
  const plan = { phases: [{ items: ["a/b", 5, "c"] }, { items: ["z"] }], modes: { ponytail: "on", caveman: "off" } };
  const ok = picksOf([{ name: "mcp__loadout__loadout_plan_submit", input: { plan }, result: '{"plan_id":"pl_1"}' }]);
  expect(ok).toEqual({ items: ["a/b", "c"], modes: ["ponytail"], accepted: true });
  expect(picksOf([{ name: "mcp__loadout__loadout_plan_submit", input: { plan: JSON.stringify(plan) }, result: "LO-101 invalid" }])?.accepted).toBe(false);
  expect(picksOf([])).toBeUndefined();
});
