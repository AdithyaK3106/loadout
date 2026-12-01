import { expect, test } from "bun:test";
import { launches, paired } from "../e2e/parallel";

test("launches marks a phase started while another is still open", () => {
  const use = (id: string, kind: string, m: string) => ({ parent_tool_use_id: null, message: { id: m, content: [{ type: "tool_use", id, name: "Agent", input: { subagent_type: `lo-phase-${kind}` } }] } });
  const done = (id: string) => ({ parent_tool_use_id: null, message: { content: [{ type: "tool_result", tool_use_id: id }] } });
  expect(launches([use("a", "code", "m1"), done("a"), use("b", "tests", "m2"), use("c", "bughunt", "m2")])).toEqual([
    { phase: "code", message: "m1", alongside: 0 },
    { phase: "tests", message: "m2", alongside: 0 },
    { phase: "bughunt", message: "m2", alongside: 1 },
  ]);
});

test("paired is true only when tests and bug hunt share one message", () => {
  const l = (phase: string, message: string) => ({ phase, message });
  expect(paired([l("code", "m1"), l("tests", "m2"), l("bughunt", "m2")])).toBe(true);
  expect(paired([l("tests", "m1"), l("bughunt", "m2")])).toBe(false);
  expect(paired([l("tests", "m1"), l("fix", "m1")])).toBe(false);
  expect(paired([])).toBe(false);
});
