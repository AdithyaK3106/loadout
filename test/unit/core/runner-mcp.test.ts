import { expect, test } from "bun:test";
import { buildRun, phaseBrief, phaseMcp } from "../../../src/core/runs/runner";
import type { Registry } from "../../../src/core/types";

const item = (type: string, activation: object = {}) => ({ type, activation });
const mcp = (o: object = {}) => item("mcp", { mcp: { delivery: "proxy", transport: "stdio", command: "x", ...o } });
const reg = {
  items: new Map<string, any>([
    ["a/one", mcp()], ["a/two", mcp()], ["a/three", mcp()], ["a/four", mcp()],
    ["a/native", mcp({ delivery: "native" })], ["a/http", mcp({ transport: "http" })], ["a/skill", item("skill")],
  ]),
} as unknown as Registry;
const plan = (items: string[]) => ({ tier: "medium" as const, phases: [{ key: "p1", kind: "code" as const, goal: "g", size: "S" as const, items, depends_on: [] }], risk: [], reasons: {}, confidence: 0.9 });
const build = (items: string[]) => buildRun(plan(items), { sid: "s", planId: "p", reg, now: 0, turn: 1 });

test("phaseMcp keeps proxyable mcp items only, at most 3, in order", () => {
  expect(phaseMcp(["a/native", "a/two", "a/skill", "a/http", "a/one", "a/missing"], reg)).toEqual(["a/two", "a/one"]);
  expect(phaseMcp(["a/one", "a/two", "a/three", "a/four"], reg)).toEqual(["a/one", "a/two", "a/three"]);
});

test("buildRun sets mcp only when non-empty; the brief names the servers and the proxy tools only then", () => {
  const without = build(["a/skill", "a/native"]);
  expect(without.phases[0]!.mcp).toBeUndefined();
  expect("mcp" in without.phases[0]!).toBe(false);
  expect(phaseBrief(without, without.phases[0]!, []).join("\n")).not.toContain("MCP servers for this phase");
  const withMcp = build(["a/one", "a/two"]);
  expect(withMcp.phases[0]!.mcp).toEqual(["a/one", "a/two"]);
  const brief = phaseBrief(withMcp, withMcp.phases[0]!, []).join("\n");
  expect(brief).toContain("MCP servers for this phase: a/one, a/two");
  expect(brief).toContain("mcp__loadout__loadout_call");
});
