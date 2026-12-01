import { expect, test } from "bun:test";
import { chooseProfile, piecesFor } from "../../../src/core/runs/profiles";
import { loadRegistry } from "../../../src/core/registry/load";

test("risk turns strict on, a forced profile wins, otherwise standard", () => {
  expect(chooseProfile({ risk: [] })).toEqual({ profile: "standard", reason: "default" });
  expect(chooseProfile({ risk: ["auth", "payments"] })).toEqual({ profile: "strict", reason: "risk: auth, payments" });
  expect(chooseProfile({ risk: ["auth"], forced: "quick" })).toEqual({ profile: "quick", reason: "forced" });
});

test("pieces per profile and kind: at most 2, only ones in the registry", async () => {
  const reg = await loadRegistry("registry/items");
  expect(piecesFor("quick", "code", reg)).toEqual([]);
  expect(piecesFor("standard", "code", reg)).toEqual(["obra/superpowers/executing-plans", "obra/superpowers/verification-before-completion"]);
  expect(piecesFor("strict", "code", reg)).toEqual(["obra/superpowers/test-driven-development", "obra/superpowers/verification-before-completion"]); // strict never has a weaker completion check than standard on code
  expect(piecesFor("strict", "fix", reg)).toEqual(["obra/superpowers/test-driven-development", "obra/superpowers/systematic-debugging"]);
  expect(piecesFor("standard", "report", reg)).toEqual([]);
  for (const p of ["quick", "standard", "strict", "spec"] as const) for (const k of ["architecture", "code", "tests", "bughunt", "fix", "report"] as const) expect(piecesFor(p, k, reg).length).toBeLessThanOrEqual(2);
});
