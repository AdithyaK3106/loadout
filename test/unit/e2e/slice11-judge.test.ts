import { expect, test } from "bun:test";
import { judgeSlice11 } from "../../e2e/slice11";

const call = (n: string, input: unknown = {}, result: unknown = "x") => ({ name: `mcp__loadout__loadout_${n}`, input, result, agent: null });
const ev = (extra: Record<string, unknown> = {}) => ({
  events: [], linksDuring: [], linksAfter: [], agentsAfter: [],
  mcpCalls: [call("checkpoint"), call("run_decide", { decision: "approve" }), call("next"), call("phase_result", {}, '{"gate":"passed"}')],
  ...extra,
});
const run = { tier: "big", status: "completed", phases: [{ key: "p1", kind: "architecture", status: "done" }] };
test("go on a completed big run", () => expect(judgeSlice11(ev(), run).verdict).toBe("go"));
test("no-go when the plan was medium", () => expect(judgeSlice11(ev(), { ...run, tier: "medium" }).notes.join()).toContain("not big"));
test("no-go without approval", () => expect(judgeSlice11(ev({ mcpCalls: [call("checkpoint")] }), { ...run, status: "awaiting_checkpoint" }).notes.join()).toContain("run_decide"));
test("no-go without a run", () => expect(judgeSlice11(ev(), null).verdict).toBe("no-go"));
// Since slice 39 the approval itself returns the first launch, and the hook hands over the rest.
test("go when no loadout_next was needed", () => expect(judgeSlice11(ev({ mcpCalls: [call("checkpoint"), call("run_decide", { decision: "approve" }), call("phase_result", {}, '{"gate":"passed"}')] }), run).notes).toEqual([]));
