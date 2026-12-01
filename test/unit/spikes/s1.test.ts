import { describe, expect, test } from "bun:test";
import { hookPairs, judge, prompt, type JudgeInput } from "../../spikes/s1";

type Rec = Record<string, unknown>;
const nonce = "s1-test1234";

const call = (name: string, args: Rec): Rec => ({ kind: "mcp", method: "tools/call", params: { name, arguments: args }, durationMs: 1 });
const hook = (event: string, stdin: Rec = {}): Rec => ({ kind: "hook", event, stdin: JSON.stringify(stdin) });
const pair = (event: string, id: string): Rec[] => [
  { type: "system", subtype: "hook_started", hook_id: id, hook_event: event },
  { type: "system", subtype: "hook_response", hook_id: id, hook_event: event },
];
const lat = (n: number, ms: number) => {
  const events: Rec[] = [];
  const arrivals: number[] = [];
  let t = 0;
  for (let k = 0; k < n; k++) {
    events.push(...pair("UserPromptSubmit", `h${k}`));
    arrivals.push(t, t + ms);
    t += 100;
  }
  return { events, arrivals };
};
const tool = (name: string): Rec => ({ type: "assistant", message: { content: [{ type: "tool_use", name }] } });

const input = (): JudgeInput => ({
  nonce,
  model: {
    events: [tool("Bash"), tool("Agent"), { type: "result", total_cost_usd: 0.02 }],
    mcpCalls: [
      call("_hook_prompt", { prompt: `x ${nonce}`, missing: "", n: 5, b: true, nested: { p: nonce }, arr: [nonce], obj: "" }),
      call("_hook_pre_tool", { tool_name: "Bash", tool_input: { command: "echo" } }),
      call("_hook_post_tool", { tool_name: "Bash", tool_response: '{"stdout":"x"}' }),
      call("_hook_subagent_start", {}),
      call("_hook_subagent_stop", {}),
      call("_hook_stop", {}),
    ],
    hookCalls: [
      hook("UserPromptSubmit"),
      hook("PreToolUse", { tool_name: "Bash" }),
      hook("PostToolUse", { tool_name: "Bash" }),
      hook("SubagentStart"),
      hook("SubagentStop"),
      hook("Stop"),
    ],
  },
  latMcp: lat(5, 5),
  latCmd: lat(5, 20),
});
const without = (i: JudgeInput, tool: string) => {
  i.model.mcpCalls = i.model.mcpCalls.filter((m) => (m.params as Rec).name !== tool);
  return i;
};

describe("hookPairs", () => {
  test("pairs by id, drops unmatched", () => {
    const ev = [...pair("A", "1"), { type: "system", subtype: "hook_started", hook_id: "2", hook_event: "B" }];
    expect(hookPairs(ev, [10, 25, 30])).toEqual([{ event: "A", hookId: "1", ms: 15 }]);
  });
});

describe("s1 judge", () => {
  test("prompt carries nonce", () => expect(prompt("n1")).toContain("pre-n1"));
  test("go", () => {
    const o = judge(input());
    expect(o.verdict).toBe("go");
    expect(o.notes).toEqual([]);
    const n = o.numbers as any;
    expect(Object.values(n.events)).toEqual(Array(6).fill("go"));
    expect(n.latency.verdict).toBe("go");
    expect(n.latency.mcpColdMs).toBe(5);
    expect(n.agentToolName).toBe("Agent");
    expect(n.substitution.objectForm).toEqual({ tool_input: "object", tool_response: "string" });
  });
  test("not reached", () => {
    const o = judge(without(input(), "_hook_stop"));
    expect(o.verdict).toBe("no-go");
    expect((o.numbers as any).events.Stop).toBe("no-go");
    expect(o.notes.join()).toContain("Stop: mcp_tool hook did not reach the probe");
  });
  test("not reached with permission denial", () => {
    const i = without(input(), "_hook_stop");
    i.model.events[2] = { type: "result", permission_denials: [{ tool_name: "mcp__probe___hook_stop" }] };
    expect(judge(i).notes.join()).toContain("permission");
  });
  test("missing Bash/Agent trigger throws", () => {
    const i = input();
    i.model.events = [{ type: "result" }];
    expect(() => judge(i)).toThrow("harness: model did not make the call that triggers PreToolUse");
  });
  test("missing Agent trigger throws", () => {
    const i = input();
    i.model.events[1] = tool("Read");
    expect(() => judge(i)).toThrow("triggers SubagentStart");
  });
  test("fired for neither hook type", () => {
    const i = without(input(), "_hook_subagent_stop");
    i.model.hookCalls = i.model.hookCalls.filter((h) => h.event !== "SubagentStop");
    const o = judge(i);
    expect(o.verdict).toBe("no-go");
    expect((o.numbers as any).notFired).toEqual(["SubagentStop"]);
    expect(o.notes).toContain("SubagentStop: event did not fire (command hook also silent)");
  });
  test("command silent but mcp call arrived counts as fired", () => {
    const i = input();
    i.model.hookCalls = i.model.hookCalls.filter((h) => h.event !== "Stop");
    const o = judge(i);
    expect(o.verdict).toBe("go");
    expect((o.numbers as any).notFired).toEqual([]);
  });
  test("prompt substitution broken", () => {
    const i = input();
    (((i.model.mcpCalls[0]!.params as Rec).arguments) as Rec).missing = "${nope}";
    const o = judge(i);
    expect((o.numbers as any).events.UserPromptSubmit).toBe("no-go");
    expect(o.notes.join()).toContain("substitution");
    expect((o.numbers as any).substitution.missing).toBe(false);
  });
  test("tool_input unusable", () => {
    const i = input();
    (((i.model.mcpCalls[1]!.params as Rec).arguments) as Rec).tool_input = "not json{";
    expect((judge(i).numbers as any).events.PreToolUse).toBe("no-go");
  });
  test("tool_response unusable", () => {
    const i = input();
    (((i.model.mcpCalls[2]!.params as Rec).arguments) as Rec).tool_response = undefined;
    expect((judge(i).numbers as any).events.PostToolUse).toBe("no-go");
  });
  test("hook calls visible to PreToolUse", () => {
    const i = input();
    i.model.hookCalls.push(hook("PreToolUse", { tool_name: "mcp__probe___hook_prompt" }));
    const o = judge(i);
    expect(o.verdict).toBe("go");
    expect((o.numbers as any).hookCallsVisibleToPreToolUse).toBe(true);
  });
  test("latency no-go", () => {
    const i = input();
    i.latMcp = lat(5, 50);
    const o = judge(i);
    expect(o.verdict).toBe("no-go");
    expect((o.numbers as any).latency.verdict).toBe("no-go");
    expect((o.numbers as any).latency.mcpColdMs).toBe(50);
  });
  test("no latency samples throws", () => {
    const i = input();
    i.latMcp = lat(1, 5);
    expect(() => judge(i)).toThrow("harness: no latency samples");
  });
});
