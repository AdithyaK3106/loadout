import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import { completedLaunch } from "../../spikes/s8";

type Rec = Record<string, unknown>;
// Real Agent PostToolUse records captured in Phase 3 (S10), unedited (D-07).
const jsonl = (n: string): Rec[] => fs.readFileSync(new URL(`./fixtures/s8/${n}`, import.meta.url), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const post = (n: string) => jsonl(n).find((h) => h.event === "PostToolUse")!;

describe("completedLaunch", () => {
  test("foreground record (status completed) counts", () => {
    expect(completedLaunch(post("s10-foreground.hooks.jsonl"), "general-purpose")).toBe(true);
  });
  test("default record (async_launched) does not", () => {
    expect(completedLaunch(post("s10-default.hooks.jsonl"), "general-purpose")).toBe(false);
  });
  test("other subagent_type does not", () => {
    expect(completedLaunch(post("s10-foreground.hooks.jsonl"), "nope")).toBe(false);
  });
});

// Real paid Haiku capture on Claude Code 2.1.323. The start session holds the real "Agent type ... not found" payload (PostToolUseFailure).
import { judge, type JudgeInput, type Kind, type Sess } from "../../spikes/s8";
const read = (n: string) => fs.readFileSync(new URL(`./fixtures/s8/${n}`, import.meta.url), "utf8");
const name = /lo-s8-[0-9a-f]{8}/.exec(read("start.stream.jsonl"))![0];
const kinds: Kind[] = ["paid", ...Array<Kind>(10).fill("probe"), "paid", "reload", "probe", "paid"];
const sess = (p: string, k: Kind[]): Sess => ({ events: jsonl(`${p}.stream.jsonl`), hookCalls: jsonl(`${p}.hooks.jsonl`), arrivals: JSON.parse(read(`${p}.arrivals.json`)), kinds: k });
const input = (): JudgeInput => ({ name, start: sess("start", kinds), cont: sess("continue", ["probe", "paid"]) });

describe("S8 judge on real payloads", () => {
  test("not-found payload is real and counts as not launched; reload and continue launch", () => {
    expect(read("start.hooks.jsonl")).toContain("not found");
    const o = judge(input());
    expect(o.numbers).toMatchObject({ verdicts: { pickup: "no-go", reloadFallback: "go", continueFallback: "go" }, continueListed: true });
    expect(o.verdict).toBe("no-go");
  });
  test("sweep lists the agent only after /reload-plugins", () => {
    const sweep = judge(input()).numbers.sweep as { turn: number; listed: boolean }[];
    expect(sweep.filter((s) => s.turn < 12).every((s) => !s.listed)).toBe(true);
    expect(sweep.filter((s) => s.turn >= 13).every((s) => s.listed)).toBe(true);
  });
  test("an is_error result without any failure hook is still not launched (D-06)", () => {
    const i = input();
    i.start.hookCalls = i.start.hookCalls.filter((h) => h.event !== "PostToolUseFailure" && h.event !== "PostToolUse");
    expect(judge(i).numbers).toMatchObject({ verdicts: { pickup: "no-go", reloadFallback: "no-go" } });
  });
  test("paid turn without Agent call where init lists the name throws", () => {
    const i = input();
    const j = i.start.events.findIndex((e) => e.type === "assistant" && JSON.stringify(e).includes("tool_use") && JSON.stringify(e).includes(name));
    i.start.events = i.start.events.map((e, k) => (k === j ? { ...e, message: { content: [] } } : e));
    // make the first init list the name so the missing call is a harness error
    const init = i.start.events.findIndex((e) => e.type === "system" && e.subtype === "init");
    i.start.events[init] = { ...i.start.events[init]!, agents: [name] };
    expect(() => judge(i)).toThrow("harness: model did not call Agent");
  });
  // CR-04: --continue starts from the start session's total (0.006016265), so its own max is the whole run.
  test("real cost is the continue session's max, start not counted twice", () => {
    expect(read("continue.stream.jsonl")).toContain('"total_cost_usd":0.006016265');
    expect(judge(input()).numbers.costUsd).toBe(0.006835105);
  });
});
