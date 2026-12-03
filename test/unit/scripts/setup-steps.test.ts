import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { PAGE, SKILL, renderPage, renderSkill } from "../../../scripts/gen-setup";
import { STEPS } from "../../../src/core/setup/steps";
import { parseArgs } from "../../../src/core/ai/envelope";

const lf = (f: string) => readFileSync(f, "utf8").replace(/\r\n/g, "\n");

test("the generated skill and page are up to date (bun run embed)", () => {
  expect(lf(SKILL)).toBe(renderSkill());
  expect(lf(PAGE)).toBe(renderPage());
});

test("seven questions in the spec's order, each with a default and its loadout ai call", () => {
  expect(STEPS.map((s) => s.id)).toEqual(["stack", "addons", "scout_model", "worker_model", "big_jobs", "spend_cap", "companions"]);
  for (const s of STEPS) {
    expect(s.question.endsWith("?")).toBe(true);
    expect(s.default.length).toBeGreaterThan(0);
    for (const call of s.calls) {
      expect(call).toStartWith("loadout ai ");
      expect(call).toContain("--group <group>");
    }
  }
});

test("every call in both texts is a verb and a set key that exist", () => {
  for (const text of [renderSkill(), renderPage()]) {
    for (const m of text.matchAll(/loadout ai (\w+)(?: (\w+))?/g)) {
      expect(["catalog", "add", "models", "set", "status", "fix", "undo", "update"]).toContain(m[1]!);
      if (m[1] === "set") expect(["scout_model", "worker_model", "big_jobs", "spend_cap", "stack", "companions"]).toContain(m[2]!);
    }
    for (const needed of ["changes nothing until", "retry", "undo all of setup", "review_token", "always-proceed", "bypass"]) expect(text).toContain(needed);
  }
  expect(parseArgs(["--group", "g"], { value: ["group"] }, "").value.group).toBe("g");
});
