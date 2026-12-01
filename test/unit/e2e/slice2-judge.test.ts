import { expect, test } from "bun:test";
import { judgeSlice2 } from "../../e2e/slice2";

const ev = (over = {}) => ({
  events: [{ type: "x", t: "[loadout] Plan pl_1 applied (small).\nAgents (launch with the Agent tool, subagent_type = name): lo-anthropics-code-reviewer" }],
  mcpCalls: [], linksDuring: [], linksAfter: [], agentsDuring: ["lo-anthropics-code-reviewer.md"], agentsAfter: [], ...over,
});

test("go when placed, summarised and released", () => expect(judgeSlice2(ev()).verdict).toBe("go"));
test("no-go when the file never appeared", () => expect(judgeSlice2(ev({ agentsDuring: [] })).notes[0]).toContain("not in"));
test("no-go when the summary lacks the Agents line", () => expect(judgeSlice2(ev({ events: [] })).verdict).toBe("no-go"));
test("no-go when a file is left behind", () => expect(judgeSlice2(ev({ agentsAfter: ["lo-x.md"] })).verdict).toBe("no-go"));
