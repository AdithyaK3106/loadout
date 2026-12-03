import { expect, test } from "bun:test";
import fs from "node:fs";
import { loadRegistry } from "../../../src/core/registry/load";

// SIMPLIFY §13: the set false skips and wrong add-ons are measured against.
test("the labelled set has coding and chat prompts, and expects only add-ons that exist", async () => {
  const { cases } = JSON.parse(fs.readFileSync("evals/labelled.json", "utf8")) as { cases: { prompt: string; coding: boolean; expect: string[] }[] };
  const reg = await loadRegistry("registry/items");
  expect(cases.filter((c) => c.coding).length).toBeGreaterThanOrEqual(20);
  expect(cases.filter((c) => !c.coding).length).toBeGreaterThanOrEqual(20);
  expect(new Set(cases.map((c) => c.prompt)).size).toBe(cases.length);
  for (const c of cases) {
    for (const id of c.expect) expect(reg.items.has(id), id).toBe(true);
    if (!c.coding) expect(c.expect).toEqual([]);
  }
});
