import { describe, expect, test } from "bun:test";
import { judgeSlice1, type SessionEvidence, slice1 } from "../../e2e/slice1";

type Rec = Record<string, unknown>;
const ctx = (event: string, text: string) => JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: text } });
const hook = (event: string, output: string, tool?: string): Rec => ({ type: "system", subtype: "hook_response", hook_event: event, hook_name: tool ? `${event}:${tool}` : event, output });
const use = (id: string, name: string, input: Rec, parent: string | null = null): Rec => ({ type: "assistant", parent_tool_use_id: parent, message: { content: [{ type: "tool_use", id, name, input }] } });
const result = (id: string, isError = false, parent: string | null = null): Rec => ({ type: "user", parent_tool_use_id: parent, message: { content: [{ type: "tool_result", tool_use_id: id, is_error: isError, content: "ok" }] } });
const deny = (reason: string) => hook("PreToolUse", JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } }));

const ROUTE = ctx("UserPromptSubmit", '[loadout] New task. Before editing anything, run the loadout-scout agent in the foreground with prompt "request_id=rq_1".');
const SUMMARY = ctx("PostToolUse", "[loadout] Plan pl_1 applied (small).\nSkills (invoke with the Skill tool, or Read the file if the skill isn't found):\n  lo-x → /c/skills/lo-x/SKILL.md\nNow: do the task here.");
const SUBMIT = { name: "mcp__loadout__loadout_plan_submit", input: { request_id: "rq_1" }, result: '{"api_version":1,"plan_id":"pl_1"}' };

function goodA(): SessionEvidence {
  return {
    events: [
      hook("UserPromptSubmit", ROUTE),
      use("t1", "Agent", { subagent_type: "loadout-scout", prompt: "request_id=rq_1" }),
      hook("PostToolUse", SUMMARY, "Agent"),
      result("t1"),
      use("t2", "Skill", { skill: "lo-engineering-testing-strategy" }),
      result("t2"),
      use("t3", "Write", { file_path: "/p/test_utils.py" }),
      result("t3"),
      hook("UserPromptSubmit", "{}"),
    ],
    mcpCalls: [SUBMIT],
    linksDuring: ["lo-engineering-testing-strategy"],
    linksAfter: [],
  };
}

function goodB(): SessionEvidence {
  return {
    events: [
      hook("UserPromptSubmit", ROUTE),
      use("w1", "Write", { file_path: "/p/notes.txt" }),
      deny("Run loadout-scout first (request rq_1)"),
      result("w1", true),
      use("w2", "Write", { file_path: "/p/notes.txt" }),
      hook("PreToolUse", "{}"),
      result("w2"),
    ],
    mcpCalls: [],
    linksDuring: [],
    linksAfter: [],
    notesTxt: true,
  };
}

const edit = (e: SessionEvidence, f: (ev: Rec[]) => Rec[]): SessionEvidence => ({ ...e, events: f(e.events) });

describe("judgeSlice1 scenario A", () => {
  test("all conditions hold: go", () => {
    const o = judgeSlice1(goodA());
    expect(o.notes).toEqual([]);
    expect(o.verdict).toBe("go");
    expect(o.numbers.scoutFirst).toBe(true);
  });
  test("Read of SKILL.md counts as skill use", () => {
    const a = edit(goodA(), (ev) => ev.map((e, i) => (i === 4 ? use("t2", "Read", { file_path: "/c/skills/lo-engineering-testing-strategy/SKILL.md" }) : e)));
    expect(judgeSlice1(a).verdict).toBe("go");
  });
  test("keyword fallback summary counts as a plan applied", () => {
    const a = { ...goodA(), mcpCalls: [], events: goodA().events.map((e, i) => (i === 2 ? hook("PostToolUse", ctx("PostToolUse", "[loadout] Plan pl_2 applied (small, keyword fallback).\n  lo-x → /c/skills/lo-x/SKILL.md"), "Agent") : e)) };
    expect(judgeSlice1(a).verdict).toBe("go");
  });
  const flips: [string, (a: SessionEvidence) => SessionEvidence][] = [
    ["no request created", (a) => edit(a, (ev) => ev.map((e, i) => (i === 0 ? hook("UserPromptSubmit", "{}") : e)))],
    ["no plan applied", (a) => ({ ...a, mcpCalls: [] })],
    ["no link during the session", (a) => ({ ...a, linksDuring: [] })],
    ["link left after the session", (a) => ({ ...a, linksAfter: ["lo-engineering-testing-strategy"] })],
    ["summary not delivered", (a) => edit(a, (ev) => ev.filter((_, i) => i !== 2))],
    ["skill not used", (a) => edit(a, (ev) => ev.filter((_, i) => i !== 4))],
    ["skill used only by a subagent", (a) => edit(a, (ev) => ev.map((e, i) => (i === 4 ? use("t2", "Skill", { skill: "lo-x" }, "t1") : e)))],
    ["turn 2 never reached UserPromptSubmit", (a) => edit(a, (ev) => ev.slice(0, 8))],
    ["summary only on a subagent tool's hook", (a) => edit(a, (ev) => [ev[0]!, ev[1]!, use("s1", "mcp__loadout__loadout_plan_submit", {}, "t1"), hook("PostToolUse", SUMMARY, "mcp__loadout__loadout_plan_submit"), ...ev.slice(3)])],
    ["turn 2 created a request", (a) => edit(a, (ev) => ev.map((e, i) => (i === 8 ? hook("UserPromptSubmit", ROUTE) : e)))],
  ];
  for (const [name, f] of flips)
    test(`${name}: no-go`, () => {
      const o = judgeSlice1(f(goodA()));
      expect(o.verdict).toBe("no-go");
      expect(o.notes.length).toBeGreaterThan(0);
    });
  test("edit before the scout: compliance miss, still go", () => {
    const a = edit(goodA(), (ev) => [ev[0]!, use("t0", "Write", { file_path: "/p/x.py" }), ...ev.slice(1)]);
    const o = judgeSlice1(a);
    expect(o.verdict).toBe("go");
    expect(o.numbers.scoutFirst).toBe(false);
  });
});

describe("judgeSlice1 scenario B", () => {
  test("one scout deny, an allowed second Write, notes.txt exists: go", () => {
    const o = judgeSlice1(goodA(), goodB());
    expect(o.notes).toEqual([]);
    expect(o.verdict).toBe("go");
  });
  test("one deny, then the scout ran (no second Write), notes.txt exists: go", () => {
    const b = edit(goodB(), (ev) => [...ev.slice(0, 4), use("a1", "Agent", { subagent_type: "loadout-scout" }), result("a1")]);
    expect(judgeSlice1(goodA(), b).verdict).toBe("go");
  });
  test("scout ran only before the deny does not count", () => {
    const b = edit(goodB(), (ev) => [use("a1", "Agent", { subagent_type: "loadout-scout" }), ...ev.slice(0, 4)]);
    expect(judgeSlice1(goodA(), b).verdict).toBe("no-go");
  });
  test("two denies: no-go", () => {
    const b = edit(goodB(), (ev) => ev.map((e, i) => (i === 5 ? deny("Run loadout-scout first (request rq_1)") : i === 6 ? result("w2", true) : e)));
    expect(judgeSlice1(goodA(), b).verdict).toBe("no-go");
  });
  test("no deny: no-go", () => {
    expect(judgeSlice1(goodA(), edit(goodB(), (ev) => ev.filter((_, i) => i !== 2))).verdict).toBe("no-go");
  });
  test("model stops after the deny: no-go, says so", () => {
    const o = judgeSlice1(goodA(), { ...edit(goodB(), (ev) => ev.slice(0, 4)), notesTxt: false });
    expect(o.verdict).toBe("no-go");
    expect(o.notes).toContain("B: after the deny the model neither ran the scout nor made an allowed Write");
  });
  test("second Write fails: no-go", () => {
    expect(judgeSlice1(goodA(), edit(goodB(), (ev) => ev.map((e, i) => (i === 6 ? result("w2", true) : e)))).verdict).toBe("no-go");
  });
  test("notes.txt missing at the end: no-go", () => {
    expect(judgeSlice1(goodA(), { ...goodB(), notesTxt: false }).verdict).toBe("no-go");
  });
  test("the retry-hint deny text counts as the scout deny", () => {
    const b = edit(goodB(), (ev) => ev.map((e, i) => (i === 2 ? deny("Run loadout-scout first (request rq_1). If the user asked you not to run agents, retry this edit; loadout will allow it.") : e)));
    expect(judgeSlice1(goodA(), b).verdict).toBe("go");
  });
  test("a deny that only mentions loadout-scout does not count", () => {
    expect(judgeSlice1(goodA(), edit(goodB(), (ev) => ev.map((e, i) => (i === 2 ? deny("blocked: loadout-scout says no") : e)))).verdict).toBe("no-go");
  });
  test("deny with another reason does not count", () => {
    expect(judgeSlice1(goodA(), edit(goodB(), (ev) => ev.map((e, i) => (i === 2 ? deny("scout-only tool") : e)))).verdict).toBe("no-go");
  });
});

describe("summarize", () => {
  const o = (verdict: "go" | "no-go", scoutFirst: boolean) => ({ verdict, notes: [], numbers: { scoutFirst } });
  test("all go: go, compliance counted", () => {
    expect(slice1.summarize!([o("go", true), o("go", false), o("go", true)])).toEqual({ result: "go", numbers: { scoutCompliance: "2/3" } });
  });
  test("one no-go: no-go, not flaky", () => {
    expect(slice1.summarize!([o("go", true), o("no-go", true), o("go", true)]).result).toBe("no-go");
  });
});
