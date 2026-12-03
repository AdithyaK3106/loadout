import { expect, test } from "bun:test";
import { BOOTSTRAP } from "../../../src/core/hooks/session";
import { judgeSlice1, type SessionEvidence } from "../../e2e/slice1";
import { picksOf } from "../../e2e/routing";
import { judgeSlice17 } from "../../e2e/slice17";
import { judgeSlice8 } from "../../e2e/slice8";

type Rec = Record<string, unknown>;
const ctx = (event: string, text: string) => JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: text } });
const hook = (event: string, output: string, tool?: string): Rec => ({ type: "system", subtype: "hook_response", hook_event: event, hook_name: tool ? `${event}:${tool}` : event, output });
const use = (id: string, name: string, input: Rec): Rec => ({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "tool_use", id, name, input }] } });
const result = (id: string): Rec => ({ type: "user", parent_tool_use_id: null, message: { content: [{ type: "tool_result", tool_use_id: id, is_error: false, content: "ok" }] } });
const ROUTE = ctx("UserPromptSubmit", '[loadout] New task. Before editing anything, run the loadout-scout agent in the foreground with prompt "request_id=rq_1".');
const SUMMARY = ctx("PostToolUse", "[loadout] Plan pl_1 applied (small).\nSkills (invoke with the Skill tool, or Read the file if the skill isn't found):\n  lo-x → /c/skills/lo-x/SKILL.md\nNow: do the task here.");
const SUBMIT = { name: "mcp__loadout__loadout_plan_submit", input: { request_id: "rq_1" }, result: '{"api_version":1,"plan_id":"pl_1"}' };

const good = (extra: Rec[] = []): SessionEvidence => ({
  events: [hook("UserPromptSubmit", ROUTE), use("t1", "Agent", { subagent_type: "loadout-scout", prompt: "request_id=rq_1" }), hook("PostToolUse", SUMMARY, "Agent"), result("t1"), use("t2", "Skill", { skill: "lo-engineering-testing-strategy" }), result("t2"), use("t3", "Write", { file_path: "/p/test_utils.py" }), result("t3"), hook("UserPromptSubmit", "{}"), ...extra],
  mcpCalls: [SUBMIT],
  linksDuring: ["lo-engineering-testing-strategy"],
  linksAfter: [],
});
const start = (output: string): Rec => hook("SessionStart", output);

test("the base evidence is a go for slice 1, so the slice 8 and 17 cases below test only their own additions", () => {
  expect(judgeSlice1(good()).verdict).toBe("go");
});

test("slice 8: go needs the bootstrap line out of the SessionStart hook; it is noted when missing", () => {
  const ok = judgeSlice8(good([start(BOOTSTRAP)]));
  expect(ok.verdict).toBe("go");
  expect(ok.numbers).toMatchObject({ bootstrap: true, whyCalled: false, linksReleased: true });
  const miss = judgeSlice8(good([start("something else")]));
  expect(miss.verdict).toBe("no-go");
  expect(miss.notes.join()).toContain("bootstrap");
});

test("slice 8: it reports a /loadout-why call and links left behind, and keeps the slice 1 notes", () => {
  const a = good([start(BOOTSTRAP)]);
  a.mcpCalls = [...a.mcpCalls, { name: "mcp__loadout__loadout_why" }];
  a.linksAfter = ["lo-x"];
  expect(judgeSlice8(a).numbers).toMatchObject({ whyCalled: true, linksReleased: false });
  expect(judgeSlice8({ events: [start(BOOTSTRAP)], mcpCalls: [], linksDuring: [], linksAfter: [] }).verdict).toBe("no-go");
});

test("slice 17: every step must exit 0 on top of the slice 1 checks", () => {
  const steps = [{ name: "install", code: 0 }, { name: "library sync", code: 0 }];
  expect(judgeSlice17(good(), steps)).toMatchObject({ verdict: "go", numbers: { steps: ["install:0", "library sync:0"] } });
  const bad = judgeSlice17(good(), [...steps, { name: "registry build", code: 1 }, { name: "doctor", code: null }]);
  expect(bad.verdict).toBe("no-go");
  expect(bad.notes).toEqual(expect.arrayContaining(["registry build exited 1", "doctor exited null"]));
  expect(judgeSlice17({ events: [], mcpCalls: [], linksDuring: [], linksAfter: [] }, steps).verdict).toBe("no-go");
});

test("routing picksOf: no plan_submit call is undefined; items, modes and acceptance come from the call", () => {
  expect(picksOf([])).toBeUndefined();
  expect(picksOf([{ name: "mcp__loadout__loadout_status" }])).toBeUndefined();
  const plan = { phases: [{ items: ["a/x", 3, "b/y"] }, { items: ["z"] }], modes: { caveman: "on", ponytail: "off" } };
  const call = (p: unknown, res: unknown) => ({ name: "mcp__loadout__loadout_plan_submit", input: { plan: p }, result: res });
  expect(picksOf([call(plan, '{"plan_id":"pl_1"}')])).toEqual({ items: ["a/x", "b/y"], modes: ["caveman"], accepted: true });
  expect(picksOf([call(JSON.stringify(plan), { plan_id: "pl_1" })])).toMatchObject({ items: ["a/x", "b/y"], accepted: true });
  expect(picksOf([call(plan, '{"error":{"code":"LO-101"}}')])!.accepted).toBe(false);
  expect(picksOf([call("not json", "")])).toEqual({ items: [], modes: [], accepted: false });
});
