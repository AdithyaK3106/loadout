import { expect, test } from "bun:test";
import { summary } from "../../../src/core/devmode";

test("the dev summary gives routed share, add-ons per prompt, latency percentiles, cost per prompt and the month against the cap", () => {
  const row = (routed: boolean, hook_ms: number, items: string[] = [], cost_usd = 0) => ({ ts: "2026-12-02T00:00:00Z", routed, items, subagents: [], hook_ms, cost_usd });
  const text = summary([row(true, 10, ["a", "b"], 0.01), row(false, 30), row(false, 20), row(true, 40, ["a"], 0.03)], { spent: 1.5, cap: 10 });
  expect(text).toContain("Prompts: 4, routed 2 (50%)");
  expect(text).toContain("Add-ons per routed prompt: 1.5");
  expect(text).toContain("Hook latency: p50 20 ms, p95 40 ms");
  expect(text).toContain("Cost per prompt: $0.0100");
  expect(text).toContain("This month: $1.50 of $10");
  expect(text).toContain("labelled set");
  expect(summary([], { spent: 0, cap: "none" })).toContain("No dev-mode rows yet");
});
