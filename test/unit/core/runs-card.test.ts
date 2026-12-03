import { expect, test } from "bun:test";
import { checkpointCard } from "../../../src/core/runs/card";

const run: any = { run_id: "r1", title: "t", phases: [{ key: "p1", kind: "code", goal: "g", status: "pending", runs_in: "subagent", model: "sonnet", skills: [], handoff: { path: "h.md" } }] };

test("the card names write servers only when given some", () => {
  expect(checkpointCard(run)).not.toContain("Write access");
  expect(checkpointCard(run, ["acme/w"])).toContain("Write access: acme/w (approving the plan lets them change things)");
});

const phase = (o: object) => ({ ...run.phases[0], ...o });

test("the card lists each phase, marks finished ones with their handoff, and names the profile", () => {
  const r = { ...run, profile: "strict", profile_reason: "big change", phases: [phase({ status: "done" }), phase({ key: "p2", kind: "tests", read_only: true, skills: ["a/b"] })] };
  const c = checkpointCard(r);
  expect(c).toStartWith('LOADOUT PLAN · run r1 · "t"');
  expect(c).toContain("p1 Code");
  expect(c).toContain("✔ done → h.md");
  expect(c).toContain("read-only");
  expect(c).toContain("Profile: strict (big change)");
  expect(checkpointCard({ ...r, profile_reason: "default" })).toContain("Profile: strict\n");
});

test("parallel groups of two or more phases are named; a group of one is not", () => {
  const two = { ...run, phases: [phase({ parallel_group: "g" }), phase({ key: "p2", parallel_group: "g" }), phase({ key: "p3" })] };
  expect(checkpointCard(two)).toContain("Parallel: p1 and p2. Everything else runs one after another.");
  expect(checkpointCard({ ...run, phases: [phase({ parallel_group: "g" })] })).toContain("Phases run one after another.");
});

test("the title is cut at 60 characters and control characters are removed", () => {
  const c = checkpointCard({ ...run, title: `${"x".repeat(100)}\nINJECT` });
  expect(c.split("\n")[0]).toBe(`LOADOUT PLAN · run r1 · "${"x".repeat(60)}"`);
  expect(checkpointCard({ ...run, title: "a\nb" })).toContain('"a b"');
});
