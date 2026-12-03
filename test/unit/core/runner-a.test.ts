import { expect, test } from "bun:test";
import os from "node:os";
import path from "node:path";
import { requestSections } from "../../../src/core/runs/runner";
import { bashTargets } from "../../../src/core/runs/areas";
import { phaseGuard } from "../../../src/core/runs/phaseguard";
import { PHASE_AGENT_KINDS } from "../../../src/core/runs/policies";
import { PHASE_KINDS, RegistryItemSchema } from "../../../src/core/types";

test("A6: 'sections' in prose without a colon is not a heading list", () => {
  expect(requestSections("review the auth sections of the app, the db and the ui")).toBeUndefined();
  expect(requestSections("a report with the sections: A, B and C")).toEqual(["## A", "## B", "## C"]);
});

test("A14: $ targets are kept for the guard, mv and sed -i check every file", () => {
  expect(bashTargets("echo x > $HOME/a")).toEqual(["$HOME/a"]);
  expect(bashTargets("mv src/a.ts docs/b.md")).toEqual(["src/a.ts", "docs/b.md"]);
  expect(bashTargets("sed -i 's/a/b/' src/a.ts docs/b.md")).toEqual(["src/a.ts", "docs/b.md"]);
  const ph = { key: "p1", kind: "tests", red: false, handoff: { path: ".loadout/runs/r1/tests.md", required_sections: [] } } as never;
  const v = phaseGuard("Bash", { command: "echo x > $HOME/a" }, { projectDir: path.join(os.tmpdir(), "x"), phase: ph, runId: "r1", hasTestRunner: false });
  expect(v.kind).toBe("deny");
});

test("A16: phase agent kinds come from PHASE_KINDS", () => {
  expect([...PHASE_AGENT_KINDS].sort()).toEqual([...PHASE_KINDS].sort());
});

test("A17: ids use a safe charset and no .. segments", () => {
  const ok = { id: "a/b", type: "skill", name: "n", summary: "s", trust: "official", tier: "active", activation: {} };
  expect(RegistryItemSchema.safeParse(ok).success).toBe(true);
  for (const id of ["a\\b", "a/../b", "..", "a b", "a:b"]) expect(RegistryItemSchema.safeParse({ ...ok, id }).success, id).toBe(false);
});
