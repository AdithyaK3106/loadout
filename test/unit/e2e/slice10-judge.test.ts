import { expect, test } from "bun:test";
import { judgeSlice10 } from "../../e2e/slice10";

const ev = (extra: Record<string, unknown> = {}) => ({
  events: [{ t: "x", input: { description: "loadout p1 code" } }],
  mcpCalls: [
    { name: "mcp__loadout__loadout_next", input: {}, result: "x", agent: null },
    { name: "mcp__loadout__loadout_phase_result", input: {}, result: '{"gate":"passed"}', agent: "tu1" },
  ],
  linksDuring: [], linksAfter: [], agentsAfter: [], ...extra,
});
const run = { status: "completed", phases: [{ key: "p1", status: "done" }] };
test("go on a completed run", () => expect(judgeSlice10(ev(), run).verdict).toBe("go"));
test("no-go without a run", () => expect(judgeSlice10(ev(), null).notes[0]).toContain("no run.json"));
test("no-go when the gate never passed", () => expect(judgeSlice10(ev({ mcpCalls: [{ name: "mcp__loadout__loadout_next", result: "x" }, { name: "mcp__loadout__loadout_phase_result", result: '{"gate":"failed"}' }] }), run).notes.join()).toContain("gate"));
test("no-go with files left behind", () => expect(judgeSlice10(ev({ agentsAfter: ["lo-rabc12-p1-code.md"] }), run).verdict).toBe("no-go"));
// Since slice 39 the PostToolUse hook hands over the next launch, so a run needs no loadout_next call.
test("go when the hook handed over every launch", () => expect(judgeSlice10(ev({ mcpCalls: [{ name: "mcp__loadout__loadout_phase_result", result: '{"gate":"passed"}' }] }), run).notes).toEqual([]));
