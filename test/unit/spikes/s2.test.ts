import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import { judge, type JudgeInput } from "../../spikes/s2";

type Rec = Record<string, unknown>;
// Real output from a paid Haiku capture on Claude Code 2.1.323 (D-07). d0 holds the real "Unknown skill" payload.
const read = (n: string) => fs.readFileSync(new URL(`./fixtures/s2/${n}`, import.meta.url), "utf8");
const jsonl = (n: string): Rec[] => read(n).split("\n").filter(Boolean).map((l) => JSON.parse(l));
const name = (n: string, arm: string) => /lo-s2-[0-9a-f]{8}-/.exec(read(n))![0] + arm;

const d2 = { name: name("d2.stream.jsonl", "d2"), events: jsonl("d2.stream.jsonl"), hookCalls: jsonl("d2.hooks.jsonl") };
const pre = Date.parse(String(d2.hookCalls.find((h) => h.event === "PreToolUse")!.ts));
const D2 = { ...d2, targetS: 2, mutatedAt: pre - 4381 };
const D0 = { name: name("d0.stream.jsonl", "d0"), events: jsonl("d0.stream.jsonl"), hookCalls: [], mutatedAt: 0, targetS: 0 };

const fineEvents = jsonl("fine.stream.jsonl");
const fineName = name("fine.stream.jsonl", "fine");
const fineArr = JSON.parse(read("fine.arrivals.json")) as number[];
const firstInit = fineEvents.findIndex((e) => e.type === "system" && e.subtype === "init" && (e.skills as string[]).includes(fineName));
const fine = { name: fineName, events: fineEvents, arrivals: fineArr, stamp: fineArr[firstInit]! - 1234 };

const copyName = name("copy.stream.jsonl", "copy");
const copy = { ...fine, name: copyName, missing: name("copy.stream.jsonl", "missing"), events: jsonl("copy.stream.jsonl"), hookCalls: jsonl("copy.hooks.jsonl"), arrivals: [] as number[], stamp: 0, method: "copy" };
copy.arrivals = copy.events.map(() => 0);

const base = (o: Partial<JudgeInput> = {}): JudgeInput => ({ absent: fine, fine, d: [D2], newSession: { name: fineName, events: fineEvents }, ...o });

describe("S2 judge", () => {
  test("real picked arm: picked, actualMs is PreToolUse ts minus mutatedAt", () => {
    const o = judge(base());
    expect(o.numbers).toMatchObject({ verdicts: { link: "go" }, delays: [{ targetS: 2, actualMs: 4381, picked: true }], firstPickupMs: 4381 });
  });

  test("real Unknown skill result: called but not picked", () => {
    expect(read("d0.stream.jsonl")).toContain("Unknown skill");
    const o = judge(base({ d: [D0] }));
    expect(o.numbers).toMatchObject({ verdicts: { link: "no-go" }, delays: [{ targetS: 0, picked: false }], firstPickupMs: null });
    expect(o.verdict).toBe("no-go");
  });

  test("real fine arm: fineDelayMs is first init listing the name minus the stamp", () => {
    expect(judge(base()).numbers.fineDelayMs).toBe(1234);
  });

  test("real copy arm: copy picked, verdicts.copy go", () => {
    const o = judge(base({ copy }));
    expect(o.numbers).toMatchObject({ verdicts: { link: "go", copy: "go" }, copy: { picked: true, method: "copy" } });
  });

  test("copy arm without its PostToolUse: verdicts.copy no-go", () => {
    const o = judge(base({ copy: { ...copy, hookCalls: copy.hookCalls.filter((h) => h.event !== "PostToolUse") } }));
    expect(o.numbers).toMatchObject({ verdicts: { copy: "no-go" } });
  });

  test("an is_error tool_result for the Skill call is not picked (D-06)", () => {
    const events = d2.events.map((e) => JSON.parse(JSON.stringify(e).replace(/("type":"tool_result")/g, '$1,"is_error":true')));
    expect(judge(base({ d: [{ ...D2, events }] })).numbers).toMatchObject({ verdicts: { link: "no-go" } });
  });

  test("copy fallback not taken is a harness error", () => {
    expect(() => judge(base({ copy: { ...copy, method: "symlink" } }))).toThrow("harness: copy fallback not taken");
  });

  // CR-04: total_cost_usd is cumulative (copy has 21 results of 0.00119617 then 0.00345463); a session costs its max.
  test("real costs: one max per session, summed across sessions", () => {
    expect(judge(base({ copy })).numbers.costUsd).toBeCloseTo(0.00142077 + 0.00345463, 10);
  });

  test("no Skill call although the init listed the name: harness error", () => {
    const events = [...d2.events.filter((e) => e.type !== "assistant"), { type: "system", subtype: "init", skills: [D2.name] }];
    expect(() => judge(base({ d: [{ ...D2, events }] }))).toThrow("harness: model did not call Skill");
  });
});
