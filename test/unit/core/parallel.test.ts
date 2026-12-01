import { describe, expect, test } from "bun:test";
import { checkpointCard } from "../../../src/core/runs/card";
import { buildRun, nextStep, phaseBrief, spawnFix } from "../../../src/core/runs/runner";
import { defaults, parseSettings } from "../../../src/core/settings";
import type { Registry } from "../../../src/core/types";

const reg = { items: new Map() } as unknown as Registry;
const ph = (key: string, kind: any, size: "S" | "M" | "L", depends_on: string[]) => ({ key, kind, goal: kind, size, items: [], depends_on });
const plan = (a: any = "tests", b: any = "bughunt", size: "M" | "L" = "M", depsB = ["p1"]) => ({
  tier: "medium" as const, risk: [], reasons: {}, confidence: 0.9,
  phases: [ph("p1", "code", "M", []), ph("p2", a, size, ["p1"]), ph("p3", b, size, depsB), ph("p4", "report", "S", ["p2", "p3"])],
});
const build = (p = plan(), o: Partial<Parameters<typeof buildRun>[1]> = { fast: true }) => buildRun(p, { sid: "s", planId: "", reg, now: 0, turn: 1, ...o });
const groups = (r: ReturnType<typeof build>) => r.phases.map((p) => p.parallel_group ?? null);
const NONE = [null, null, null, null];

describe("which phases may run together", () => {
  test("tests beside bughunt with the same dependencies, when +fast", () => expect(groups(build())).toEqual([null, "p2", "p2", null]));
  test("not without +fast at size M", () => expect(groups(build(plan(), {}))).toEqual(NONE));
  test("both size L is enough", () => expect(groups(build(plan("tests", "bughunt", "L"), {}))).toEqual([null, "p2", "p2", null]));
  test("parallel.default: allow is enough", () => {
    const s = parseSettings("parallel:\n  default: allow\n");
    expect(groups(build(plan(), { settings: s.ok ? s.value : defaults() }))).toEqual([null, "p2", "p2", null]);
  });
  test("never two of one kind, never a source writer, never a dependent pair", () => {
    expect(groups(build(plan("tests", "tests")))).toEqual(NONE);
    expect(groups(build(plan("code", "bughunt")))).toEqual(NONE);
    expect(groups(build(plan("tests", "fix")))).toEqual(NONE);
    expect(groups(build(plan("tests", "bughunt", "M", ["p2"])))).toEqual(NONE);
  });
  test("only neighbours pair, so a later phase never jumps ahead of the one between", () => {
    const p = plan("tests", "code", "M", ["p2"]);
    p.phases.splice(3, 1, ph("p4", "bughunt", "M", ["p1"]));
    expect(groups(build(p))).toEqual(NONE);
  });
  test("a third ready phase is not added to a pair", () => {
    const p = plan();
    p.phases.splice(3, 1, ph("p4", "research", "M", ["p1"]));
    expect(groups(build(p))).toEqual([null, "p2", "p2", null]);
  });
});

describe("running a group", () => {
  const ready = () => {
    const r = build();
    r.phases[0]!.status = "done";
    return r;
  };
  test("both are launched at once; nothing else until both are done", () => {
    const r = ready();
    expect(nextStep(r)).toMatchObject({ launch: [{ key: "p2" }, { key: "p3" }], remaining: ["p4"] });
    r.phases[1]!.status = "done";
    r.phases[2]!.status = "running";
    expect(nextStep(r)).toMatchObject({ launch: [], waiting_on: ["p3"] });
  });
  test("a member whose partner is already done runs alone", () => {
    const r = ready();
    r.phases[1]!.status = "done";
    expect((nextStep(r) as any).launch.map((p: any) => p.key)).toEqual(["p3"]);
  });
  test("a re-check after a fix has no group", () => {
    const r = ready();
    const { recheck } = spawnFix(r, r.phases[2]!, { round: 1, escalate: false, summary: "x" });
    expect(recheck.parallel_group).toBeUndefined();
  });
  test("a grouped phase is told another one is working; others are not", () => {
    const r = ready();
    expect(phaseBrief(r, r.phases[1]!, []).join("\n")).toContain("Another phase of this run");
    expect(phaseBrief(r, r.phases[0]!, []).join("\n")).not.toContain("Another phase of this run");
  });
  test("the plan card says which phases run together", () => {
    expect(checkpointCard(build())).toContain("Parallel: p2 and p3");
    expect(checkpointCard(build(plan(), {}))).toContain("Phases run one after another.");
    expect(checkpointCard(build(plan(), {}))).not.toContain("not available yet");
  });
});
