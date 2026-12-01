import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { blank, blockOut, contextOut, denyOut, isAsyncLaunch, parseMaybeJson } from "../../../src/core/hookio";

const dir = "evals/fixtures/S10/linux-x64-2.1.323/run1/";
const resp = (f: string) => {
  const rec = readFileSync(dir + f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
    .find((r) => r.event === "PostToolUse" && JSON.parse(r.stdin).tool_name === "Agent");
  return JSON.parse(rec.stdin).tool_response;
};

test("parseMaybeJson / blank", () => {
  expect(parseMaybeJson('{"a":1}')).toEqual({ a: 1 });
  expect(parseMaybeJson("not json")).toBe("not json");
  expect(parseMaybeJson({ a: 1 })).toEqual({ a: 1 });
  expect([blank(""), blank(null), blank(undefined), blank("x")]).toEqual([undefined, undefined, undefined, "x"]);
});

test("isAsyncLaunch on real S10 records and both shapes", () => {
  expect(isAsyncLaunch(resp("default.hooks.jsonl"))).toBe(true);
  expect(isAsyncLaunch(resp("foreground.hooks.jsonl"))).toBe(false);
  expect(isAsyncLaunch({ status: "async_launched" })).toBe(true);
  expect(isAsyncLaunch(JSON.stringify({ isAsync: true }))).toBe(true);
  expect(isAsyncLaunch(undefined)).toBe(false);
  expect(isAsyncLaunch("plain text")).toBe(false);
});

test("output builders", () => {
  expect(contextOut("PostToolUse", "hi")).toEqual({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "hi" } });
  expect(denyOut("no")).toEqual({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "no" } });
  expect(blockOut("why")).toEqual({ decision: "block", reason: "why" });
});
