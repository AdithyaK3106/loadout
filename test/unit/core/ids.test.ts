import { expect, test } from "bun:test";
import { newId, SID_RE } from "../../../src/core/ids";

test("newId shape and uniqueness", () => {
  expect(newId("rq")).toMatch(/^rq_[0-9A-HJKMNP-TV-Z]{10}$/);
  expect(newId("pl")).toMatch(/^pl_[0-9A-HJKMNP-TV-Z]{10}$/);
  expect(new Set(Array.from({ length: 1000 }, () => newId("rq"))).size).toBe(1000);
});

test("SID_RE bounds", () => {
  expect(SID_RE.test("abcd1234")).toBe(true);
  expect(SID_RE.test("short")).toBe(false);
  expect(SID_RE.test("a".repeat(65))).toBe(false);
});
