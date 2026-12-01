import { describe, expect, test } from "bun:test";
import { judge } from "../../spikes/s10";

type Rec = Record<string, unknown>;
const ctx = "ctx-n";
const sub = "sub-n";
const ID = "toolu_1";
const PROMPT = `Reply with exactly: ${sub}`;
// Shapes follow evals/fixtures/S10/linux-x64-2.1.323 (Claude Code 2.1.323).
const use = (name = "Agent"): Rec => ({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "tool_use", id: ID, name, input: { prompt: PROMPT, subagent_type: "general-purpose" } }] } });
const toolResult = (text: string): Rec => ({ type: "user", parent_tool_use_id: null, message: { content: [{ tool_use_id: ID, type: "tool_result", content: [{ type: "text", text }] }] } });
const say = (text: string, parent: string | null = null): Rec => ({ type: "assistant", parent_tool_use_id: parent, message: { content: [{ type: "text", text }] } });
const started: Rec = { type: "system", subtype: "task_started", tool_use_id: ID, is_backgrounded: true, prompt: PROMPT };
const notified = (summary: string): Rec => ({ type: "system", subtype: "task_notification", tool_use_id: ID, status: "completed", summary });
const ACK = "Async agent launched successfully. (This tool result is internal metadata.)\nagentId: a1";
const result = (r: string): Rec => ({ type: "result", result: r, total_cost_usd: 0.02 });

const ASYNC = { isAsync: true, status: "async_launched", agentId: "a1", description: "d", prompt: PROMPT, outputFile: "<TMP>/a1.output", canReadOutputFile: true };
const SYNC = { status: "completed", prompt: PROMPT, agentId: "a1", content: [{ type: "text", text: sub }] };
const rec = (tool_name: string, tool_response: unknown): Rec => ({ event: "PostToolUse", stdin: JSON.stringify({ tool_name, tool_input: { prompt: PROMPT }, tool_response }) });
const arms = (d: { events: Rec[]; hookCalls: Rec[] }, f = d) => ({ default: d, foreground: f });

// Async launch: ack tool_result, sub-agent streams its own reply, then (optionally) the completed notification.
const asyncEvents = (o: { notify?: boolean; reply?: string } = {}): Rec[] => [
  use(),
  started,
  toolResult(ACK),
  say(sub, ID),
  ...(o.notify === false ? [] : [notified(sub)]),
  say(o.reply ?? `${sub} ${ctx}`),
  result(o.reply ?? `${sub} ${ctx}`),
];

describe("s10 judge", () => {
  test("sync final: tool_result carries the output", () => {
    const d = { events: [use("Task"), toolResult(sub), say(`${sub} ${ctx}`), result(`${sub} ${ctx}`)], hookCalls: [rec("Task", SYNC)] };
    const o = judge({ arms: arms(d), ctx, sub });
    expect(o.verdict).toBe("go");
    expect(o.numbers).toMatchObject({ arms: { default: { fired: true, toolName: "Task", delivered: true, responseKind: "final", responseStatus: "completed", finalReplyVisible: true, finalReplyVia: "tool_result" } } });
  });
  test("async launch-ack, output via task_notification", () => {
    const d = { events: asyncEvents(), hookCalls: [rec("Agent", ASYNC)] };
    const o = judge({ arms: arms(d), ctx, sub });
    expect(o.verdict).toBe("go");
    expect(o.numbers).toMatchObject({ arms: { default: { toolName: "Agent", responseKind: "launch-ack", responseStatus: "async_launched", finalReplyVisible: true, finalReplyVia: "task_notification" } } });
  });
  test("echoed prompt, ack and sub-agent's own message are not a visible reply", () => {
    const d = { events: asyncEvents({ notify: false }), hookCalls: [rec("Agent", ASYNC)] };
    const o = judge({ arms: arms(d), ctx, sub });
    expect(o.numbers).toMatchObject({ arms: { default: { responseKind: "launch-ack", finalReplyVisible: false, finalReplyVia: null } } });
    const echo = { events: [use(), toolResult(PROMPT), result(ctx)], hookCalls: [rec("Agent", { status: "completed", prompt: PROMPT })] };
    expect(judge({ arms: arms(echo), ctx, sub }).numbers).toMatchObject({ arms: { default: { responseKind: "final", finalReplyVisible: false } } });
  });
  test("code word only in the sub-agent's message is not delivered", () => {
    const d = { events: [use(), toolResult(ACK), say(ctx, ID), result("")], hookCalls: [rec("Agent", ASYNC)] };
    const o = judge({ arms: arms(d), ctx, sub });
    expect(o.verdict).toBe("no-go");
    expect(o.notes.join()).toContain("additionalContext not delivered");
  });
  test("records whether the foreground arm ran in the foreground", () => {
    const bg = { events: asyncEvents(), hookCalls: [rec("Agent", ASYNC)] };
    const fg = { events: [use(), toolResult(sub), say(`${sub} ${ctx}`), result(`${sub} ${ctx}`)], hookCalls: [rec("Agent", SYNC)] };
    const a = judge({ arms: arms(bg), ctx, sub });
    expect(a.verdict).toBe("go");
    expect(a.notes.join()).toContain("foreground arm did not run in the foreground (background: true)");
    expect(a.numbers).toMatchObject({ arms: { default: { background: true }, foreground: { background: true } } });
    const b = judge({ arms: arms(bg, fg), ctx, sub });
    expect(b.notes).toEqual([]);
    expect(b.numbers).toMatchObject({ arms: { default: { background: true }, foreground: { background: false } } });
  });
  test("not fired", () => {
    const d = { events: asyncEvents(), hookCalls: [] };
    const o = judge({ arms: arms(d), ctx, sub });
    expect(o.verdict).toBe("no-go");
    expect(o.notes.join()).toContain("PostToolUse did not fire for Agent/Task");
    expect(o.numbers).toMatchObject({ arms: { default: { fired: false, responseKind: null } } });
  });
  test("not delivered", () => {
    const d = { events: asyncEvents({ reply: "nothing" }), hookCalls: [rec("Agent", ASYNC)] };
    const o = judge({ arms: arms(d), ctx, sub });
    expect(o.verdict).toBe("no-go");
    expect(o.notes.join()).toContain("additionalContext not delivered");
  });
  test("no Agent call throws", () => {
    const d = { events: [result("")], hookCalls: [] };
    expect(() => judge({ arms: arms(d), ctx, sub })).toThrow("harness: model did not call the Agent tool (default)");
  });
  test("one arm enough", () => {
    const good = { events: asyncEvents(), hookCalls: [rec("Agent", ASYNC)] };
    const bad = { events: asyncEvents({ reply: "" }), hookCalls: [] };
    expect(judge({ arms: arms(bad, good), ctx, sub }).verdict).toBe("go");
  });
});
