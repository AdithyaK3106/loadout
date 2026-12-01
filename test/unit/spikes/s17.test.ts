import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import { FAKE, isModelUnavailable, judge, type Arm } from "../../spikes/s17";

type Rec = Record<string, unknown>;
const fx = (n: string) => fs.readFileSync(new URL(`./fixtures/${n}`, import.meta.url), "utf8");
const jsonl = (n: string, from = "lo-s8-2d568e22", to = "lo-s17-fake"): Rec[] => fx(n).replaceAll(from, to).split("\n").filter(Boolean).map((l) => JSON.parse(l));
const parse = (s: unknown): Rec => JSON.parse(String(s));

// Real S8 records with the agent name swapped: the failed launch (S8 not-found) and the finished launch.
const s8 = { hooks: jsonl("s8/start.hooks.jsonl"), events: jsonl("s8/start.stream.jsonl") };
const failId = "toolu_0138kvWQ7YmuViZg4Lq5ADXx";
const okId = "toolu_01DirjrPEri4r7q9p6PwiEoH";
const NOT_FOUND = String(parse(s8.hooks.find((h) => h.event === "PostToolUseFailure")!.stdin).error);
const only = (id: string): Arm => ({
  events: s8.events.filter((e) => JSON.stringify(e).includes(id)),
  hookCalls: s8.hooks.filter((h) => !String(h.stdin).includes("toolu_") || String(h.stdin).includes(id)),
});
const withError = (text: string): Arm => {
  const a = only(failId);
  return { events: a.events, hookCalls: a.hookCalls.map((h) => (h.event === "PostToolUseFailure" ? { ...h, stdin: JSON.stringify({ ...parse(h.stdin), error: text }) } : h)) };
};
const MSG = `There's an issue with the selected model (${FAKE}). It may not exist or you may not have access to it.`;

// Real 2.1.323 captures (S17 front: agent file model, env: ANTHROPIC_DEFAULT_OPUS_MODEL).
const real = (a: string) => ({ events: jsonl(`s17/${a}.stream.jsonl`, "x", "x"), hookCalls: jsonl(`s17/${a}.hooks.jsonl`, "x", "x") });
const realErr = (a: string) => String(parse(real(a).hookCalls.find((h) => h.event === "PostToolUseFailure")!.stdin).error);

describe("isModelUnavailable", () => {
  test("true on the real captured front and env errors", () => {
    expect(isModelUnavailable(realErr("front"))).toBe(true);
    expect(isModelUnavailable(realErr("env"))).toBe(true);
  });
  test("real captures judge to error/go on both arms", () => {
    const r = judge({ front: real("front"), env: real("env") });
    expect(r.numbers.outcome).toEqual({ front: "error", env: "error" });
    expect(r.numbers.verdicts).toEqual({ front: "go", env: "go" });
    expect(r.numbers.errorText).toBe(realErr("front"));
  });
  test("false on the real S8 not-found launch error and on the concurrency cap", () => {
    expect(isModelUnavailable(NOT_FOUND)).toBe(false);
    expect(isModelUnavailable("Concurrent subagent limit reached. Do not retry")).toBe(false);
  });
  test("true on the 2.1.323 selected-model string", () => expect(isModelUnavailable(MSG)).toBe(true));
});

describe("judge", () => {
  test("matching error => error outcome, go, text kept", () => {
    const r = judge({ front: withError(MSG) });
    expect(r.numbers.outcome).toEqual({ front: "error" });
    expect(r.numbers.verdicts).toEqual({ front: "go" });
    expect(r.numbers.errorText).toBe(MSG);
  });
  test("non-matching error => no-go", () => {
    expect(judge({ front: only(failId) }).verdict).toBe("no-go");
  });
  test("completed launch on another model => switched, go", () => {
    const r = judge({ front: only(okId) });
    expect(r.numbers.outcome).toEqual({ front: "switched" });
    expect(r.numbers.resolvedModel).toEqual({ front: "claude-haiku-5-5" });
    expect(r.numbers.requested).toBe(FAKE);
    expect(r.verdict).toBe("go");
  });
  test("no outcome at all => harness error", () => {
    expect(() => judge({ front: { events: only(okId).events, hookCalls: [] } })).toThrow("harness: no fake-model outcome");
  });
  test("fake model accepted (resolvedModel equal to the fake) => accepted outcome, no-go, no throw", () => {
    const a = only(okId);
    const hookCalls = a.hookCalls.map((h) => (h.event === "PostToolUse" ? { ...h, stdin: JSON.stringify({ ...parse(h.stdin), tool_response: { ...(parse(h.stdin).tool_response as Rec), resolvedModel: FAKE } }) } : h));
    const r = judge({ front: { events: a.events, hookCalls } });
    expect(r.numbers.outcome).toEqual({ front: "accepted" });
    expect(r.numbers.verdicts).toEqual({ front: "no-go" });
    expect(r.numbers.resolvedModel).toEqual({ front: FAKE });
  });
  test("completed launch with no resolvedModel => accepted, no-go", () => {
    const a = only(okId);
    const hookCalls = a.hookCalls.map((h) => (h.event === "PostToolUse" ? { ...h, stdin: JSON.stringify({ ...parse(h.stdin), tool_response: { ...(parse(h.stdin).tool_response as Rec), resolvedModel: undefined } }) } : h));
    expect(judge({ front: { events: a.events, hookCalls } }).numbers.outcome).toEqual({ front: "accepted" });
  });
  test("retry with completed sonnet launch => retryNextModel go", () => {
    const hookCalls = jsonl("s8/start.hooks.jsonl", "lo-s8-2d568e22", "lo-s17-ok").map((h) => (h.event === "PostToolUse" ? { ...h, stdin: JSON.stringify({ ...parse(h.stdin), tool_input: { ...(parse(h.stdin).tool_input as Rec), model: "sonnet" } }) } : h));
    expect(judge({ retry: { events: [], hookCalls } }).numbers.fallbackVerdicts).toEqual({ retryNextModel: "go" });
  });
});
