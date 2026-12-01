import { expect, test } from "bun:test";
import { judgeSlice29 } from "../../e2e/slice29";

const e = (kind: string, data: Record<string, unknown>) => ({ kind, data });
const bound = e("phase", { status: "bound", phase: "p1" });
test("go when the run completed; counts the guard reasons", () => {
  const o = judgeSlice29([bound, e("guard", { phase: "p1", reason: "strict test-first: write a failing test" }), e("guard", { phase: "p1", reason: "outside phase write area: x" })], { status: "completed" });
  expect(o.verdict).toBe("go");
  expect(o.numbers).toMatchObject({ testFirstBlocks: 1, areaBlocks: 1 });
});
test("no-go for a stuck run, no binding or a strange denial", () => {
  expect(judgeSlice29([bound], { status: "running" }).verdict).toBe("no-go");
  expect(judgeSlice29([], { status: "completed" }).notes.join()).toContain("no phase was bound");
  expect(judgeSlice29([bound, e("guard", { phase: "p1", reason: "weird" })], { status: "completed" }).notes.join()).toContain("unexpected");
});
