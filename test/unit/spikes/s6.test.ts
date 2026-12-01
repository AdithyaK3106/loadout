import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import { initListsAsk, judge, type Side } from "../../spikes/s6";

type Rec = Record<string, unknown>;
// Real PreToolUse/SubagentStart/PostToolUse records from S3 (Claude Code 2.1.323), unedited except where a case changes one field (D-15).
const jsonl = (n: string): Rec[] => fs.readFileSync(new URL(`./fixtures/s3/${n}`, import.meta.url), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const parse = (s: unknown): Rec => JSON.parse(String(s));
const hooks = jsonl("opt.hooks.jsonl");
const pre = hooks.find((h) => h.event === "PreToolUse")!;
const start = hooks.find((h) => h.event === "SubagentStart")!;
const agentId = parse(start.stdin).agent_id as string;
const ask = (agent_id?: string): Rec => ({ ...pre, stdin: JSON.stringify({ ...parse(pre.stdin), tool_name: "AskUserQuestion", ...(agent_id ? { agent_id } : {}) }) });
const startOf = (type: string): Rec => ({ ...start, stdin: JSON.stringify({ ...parse(start.stdin), agent_type: type }) });
const marker: Rec = { ...pre, event: "PostToolUse", stdin: JSON.stringify({ ...parse(pre.stdin), tool_name: "Bash", agent_id: agentId, tool_input: { command: "echo s6-unavailable-abc" } }) };
const side = (...hookCalls: Rec[]): Side => ({ events: [], hookCalls });
const mode = (control: Side, sub: Side) => ({ control, sub });

describe("S6 judge on real S3 hook records", () => {
  test("control calls, subagent does not: go", () => {
    const o = judge({ p: mode(side(ask()), side(startOf("lo-s6-probe"), marker)) });
    expect(o.verdict).toBe("go");
    expect((o.numbers as Rec).modes).toEqual({ p: "go" });
  });
  test("subagent started but did nothing (no marker): inconclusive, not go", () => {
    const o = judge({ p: mode(side(ask()), side(startOf("lo-s6-probe"), marker)), tui: mode(side(ask()), side(startOf("lo-s6-probe"))) });
    const n = o.numbers as { modes: Rec; verdicts: Rec };
    expect(n.modes).toEqual({ p: "go", tui: "inconclusive" });
    expect(n.verdicts.tui).toBeUndefined();
    expect(() => judge({ p: mode(side(ask()), side(startOf("lo-s6-probe"))) })).toThrow("harness: no conclusive mode");
  });
  test("subagent PreToolUse with real agent_id: no-go plus milestone B note", () => {
    const o = judge({ p: mode(side(ask()), side(startOf("lo-s6-probe"), ask(agentId))) });
    expect(o.verdict).toBe("no-go");
    expect(o.notes).toContain("milestone B note: AskUserQuestion available to subagents");
  });
  test("control made no call: mode inconclusive, not a verdict", () => {
    const o = judge({ p: mode(side(ask()), side(startOf("lo-s6-probe"), marker)), tui: mode(side(), side(startOf("lo-s6-probe"))) });
    const n = o.numbers as { modes: Rec; verdicts: Rec };
    expect(n.modes.tui).toBe("inconclusive");
    expect(n.verdicts.tui).toBeUndefined();
  });
  test("both modes inconclusive throws", () => {
    expect(() => judge({ p: mode(side(), side()), tui: mode(side(), side()) })).toThrow("harness: no conclusive mode");
  });
  test("subagent never started in a conclusive mode throws", () => {
    expect(() => judge({ p: mode(side(ask()), side()) })).toThrow("harness: probe subagent never started");
  });
  test("init tools from a real stream: no AskUserQuestion", () => {
    const events = fs.readFileSync(new URL("./fixtures/s3/opt.stream.jsonl", import.meta.url), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    expect(initListsAsk(events)).toBe(false);
  });
  test("subagent Bash marker is recorded in detail", () => {
    const o = judge({ p: mode(side(ask()), side(startOf("lo-s6-probe"), marker)) });
    expect(o.verdict).toBe("go");
    expect(((o.numbers as Rec).detail as Rec).p).toMatchObject({ markerSeen: true });
  });
});

describe("S6 judge on the real paid capture (Linux, 2.1.323)", () => {
  const rd = (n: string) => fs.readFileSync(new URL(`./fixtures/s6/${n}`, import.meta.url), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Rec);
  const real = (arm: string, stream = false): Side => ({ events: stream ? rd(`${arm}.stream.jsonl`) : [], hookCalls: rd(`${arm}.hooks.jsonl`) });
  test("-p: control never called it, init omits AskUserQuestion: inconclusive", () => {
    expect(initListsAsk(real("pControl", true).events)).toBe(false);
    expect(() => judge({ p: { control: real("pControl", true), sub: real("pSub", true) } })).toThrow("harness: no conclusive mode");
  });
  test("tui: control called, subagent did not: go", () => {
    const o = judge({ p: { control: real("pControl", true), sub: real("pSub", true) }, tui: { control: real("tuiControl"), sub: real("tuiSub") } });
    expect((o.numbers as Rec).modes).toEqual({ p: "inconclusive", tui: "go" });
    expect(((o.numbers as Rec).detail as Rec).tui).toMatchObject({ controlCalled: true, subCalled: false, subagentStarted: true, markerSeen: true });
  });
});
