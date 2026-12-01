import { expect, test } from "bun:test";
import { checkpointCard } from "../../../src/core/runs/card";

const run: any = { run_id: "r1", title: "t", phases: [{ key: "p1", kind: "code", goal: "g", status: "pending", runs_in: "subagent", model: "sonnet", skills: [], handoff: { path: "h.md" } }] };

test("the card names write servers only when given some", () => {
  expect(checkpointCard(run)).not.toContain("Write access");
  expect(checkpointCard(run, ["acme/w"])).toContain("Write access: acme/w (approving the plan lets them change things)");
});
