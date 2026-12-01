import { expect, test } from "bun:test";
import { judgeSlice30 } from "../../e2e/slice30";

const g = (semantic: string) => ({ kind: "gate", data: { semantic } });
test("go when a check actually ran", () => expect(judgeSlice30([g("unavailable"), g("passed")]).verdict).toBe("go"));
test("no-go when none was attempted or all were unavailable", () => {
  expect(judgeSlice30([]).notes.join()).toContain("no semantic check");
  expect(judgeSlice30([g("unavailable")]).notes.join()).toContain("unavailable");
});
