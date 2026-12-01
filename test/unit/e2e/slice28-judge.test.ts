import { expect, test } from "bun:test";
import { judgeSlice28 } from "../../e2e/slice28";

const e = (status: string, phase = "p1") => ({ kind: "phase", data: { status, phase } });
test("go when a phase was bound and its tool calls carried the id", () => expect(judgeSlice28([e("bound"), e("tool")]).verdict).toBe("go"));
test("no-go without a binding, or without attributed tool calls", () => {
  expect(judgeSlice28([e("tool")]).notes.join()).toContain("no phase agent was bound");
  expect(judgeSlice28([e("bound")]).notes.join()).toContain("none of its edit");
});
test("no-go for a tool call on a phase that was never bound", () => expect(judgeSlice28([e("bound", "p1"), e("tool", "p2")]).verdict).toBe("no-go"));
