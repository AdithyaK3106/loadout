import { expect, test } from "bun:test";
import { judgeSlice24 } from "../../e2e/slice24";

const call = (n: string, result: unknown = "x") => ({ name: `mcp__loadout__loadout_${n}`, input: {}, result, agent: null });
const ev = (extra: Record<string, unknown> = {}) => ({ events: [{ t: "MCP servers (find tools with" }], mcpCalls: [call("find"), call("call", [{ type: "text", text: "hello world" }])], linksDuring: [], linksAfter: [], ...extra });
test("go when the downstream answer came back", () => expect(judgeSlice24(ev()).verdict).toBe("go"));
test("no-go without a call", () => expect(judgeSlice24(ev({ mcpCalls: [call("find")] })).notes.join()).toContain("never called loadout_call"));
test("no-go on a wrong answer or a missing summary line", () => {
  expect(judgeSlice24(ev({ mcpCalls: [call("call", "oops")] })).verdict).toBe("no-go");
  expect(judgeSlice24(ev({ events: [] })).notes.join()).toContain("never mentioned MCP");
});
