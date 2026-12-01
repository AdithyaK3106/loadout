import { expect, test } from "bun:test";
import { summarize, TASKS } from "../../e2e/bench";

const cell = (condition: "baseline" | "loadout", costUsd: number, sonnetOut: number, haikuOut: number, passed = true) => ({ task: "t", condition, costUsd, ms: 2000, turns: 3, passed, models: { "claude-sonnet-5-5": { input: 1, output: sonnetOut, cacheRead: 0, cacheCreation: 0, costUsd }, "claude-haiku-5-5": { input: 1, output: haikuOut, cacheRead: 0, cacheCreation: 0, costUsd: 0 } } });
test("summarize adds up cost, output tokens, the main model's output tokens, time and passes per condition", () => {
  const s = summarize([cell("baseline", 0.5, 1000, 0), cell("baseline", 0.3, 500, 0, false), cell("loadout", 0.4, 300, 700)]);
  expect(s.baseline).toMatchObject({ cost: 0.8, output: 1500, main_model_output: 1500, seconds: 4, passed: 1, of: 2 });
  expect(s.loadout).toMatchObject({ cost: 0.4, output: 1000, main_model_output: 300, passed: 1, of: 1 });
});
test("every task has a prompt and a runnable check", () => {
  for (const t of TASKS) {
    expect(t.prompt.length).toBeGreaterThan(40);
    expect(t.check).toMatch(/test_\w+\.py/);
  }
});
