import { describe, expect, test } from "bun:test";
import { judge } from "../../spikes/s5";

type Rec = Record<string, unknown>;
const nonce = "n1";
const bash = (command: string): Rec => ({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command } }] } });
const events = (): Rec[] => [bash(`echo ok-${nonce}`), bash(`sh -c 'echo bad-${nonce}; exit 7'`), { type: "result", total_cost_usd: 0.01 }];
const hook = (event: string, p: Rec): Rec => ({ event, stdin: JSON.stringify(p) });
const passHook = hook("PostToolUse", { tool_input: { command: `echo ok-${nonce}` }, tool_response: { stdout: `ok-${nonce}`, interrupted: false } });
const failHook = hook("PostToolUseFailure", { tool_input: { command: `sh -c 'echo bad-${nonce}; exit 7'` }, error: `Exit code 7\nbad-${nonce}` });

describe("s5 judge", () => {
  test("failure event", () => {
    const o = judge({ events: events(), hookCalls: [passHook, failHook], nonce });
    expect(o.verdict).toBe("go");
    expect(o.numbers).toMatchObject({ fail: { event: "PostToolUseFailure", exitCode: 7, outputVisible: true }, pass: { responseKeys: ["stdout", "interrupted"] } });
  });
  test("exit_code in PostToolUse", () => {
    const f = hook("PostToolUse", { tool_input: { command: `bad-${nonce}` }, tool_response: { exit_code: 7, stdout: `bad-${nonce}` } });
    const o = judge({ events: events(), hookCalls: [passHook, f], nonce });
    expect(o.verdict).toBe("go");
    expect(o.numbers).toMatchObject({ fail: { event: "PostToolUse", exitCode: 7 } });
  });
  test("not derivable", () => {
    const f = hook("PostToolUseFailure", { tool_input: { command: `bad-${nonce}` }, error: "failed" });
    const o = judge({ events: events(), hookCalls: [passHook, f], nonce });
    expect(o.verdict).toBe("no-go");
    expect(o.notes.join()).toContain("exit code not derivable");
  });
  test("pass not run throws", () => {
    expect(() => judge({ events: [{ type: "result" }], hookCalls: [], nonce })).toThrow("harness: model did not run the passing command");
  });
  test("cost", () => {
    expect(judge({ events: events(), hookCalls: [passHook, failHook], nonce }).numbers.costUsd).toBe(0.01);
  });
});
