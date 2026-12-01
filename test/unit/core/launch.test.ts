import { expect, test } from "bun:test";
import { join } from "node:path";
import { buildRun, dropRedundantFix, launchSpec, phaseBrief, spawnFix } from "../../../src/core/runs/runner";
import type { Registry } from "../../../src/core/types";

const reg = { items: new Map<string, any>([["obra/superpowers/test-driven-development", { type: "skill", activation: {} }]]) } as unknown as Registry;
const plan = {
  tier: "medium" as const, risk: [], reasons: {}, confidence: 0.9,
  phases: [
    { key: "p1", kind: "code" as const, goal: "build it", size: "M" as const, items: [], depends_on: [] },
    { key: "p2", kind: "tests" as const, goal: "test it", size: "M" as const, items: ["obra/superpowers/test-driven-development"], depends_on: ["p1"] },
  ],
};
const run = buildRun(plan, { sid: "s", planId: "p", reg, now: 0, turn: 1 });
const [p1, p2] = run.phases as [any, any];

test("phases are the installed lo-phase-<kind> agents; fix phases are lo-phase-fix", () => {
  expect(run.phases.map((p) => p.agent)).toEqual(["lo-phase-code", "lo-phase-tests"]);
  expect("agents_ready_at" in run).toBe(false);
  const r = structuredClone(run);
  const { fix, recheck } = spawnFix(r, r.phases[1]!, { round: 1, escalate: false, summary: "x" });
  expect(fix.agent).toBe("lo-phase-fix");
  expect(recheck.agent).toBe("lo-phase-tests");
  expect("inline" in fix || "inline" in recheck).toBe(false);
});

test("launch: subagent_type lo-phase-<kind>, the prompt points at the brief", () => {
  const s = launchSpec(run, p1, { claudeDir: "/c", inputs: {} });
  expect(s.agent).toEqual({
    subagent_type: "lo-phase-code", model: "sonnet", effort: "medium", isolation: null, run_in_background: false, description: "loadout p1 code",
    prompt: `Read .loadout/runs/${run.run_id}/p1-brief.md and do exactly what it says: you are phase p1 (code) of loadout run ${run.run_id}.`,
  });
  expect(s.brief).toBe(phaseBrief(run, p1, []).join("\n"));
});

test("the brief carries skill paths and input handoffs: capped at 6000 characters, a missing one listed as not written", () => {
  const h = p1.handoff.path;
  const long = "a".repeat(5990) + "b".repeat(20);
  const s = launchSpec(run, p2, { claudeDir: "/c", inputs: { [h]: long } });
  const lines = phaseBrief(run, p2, [h]);
  expect(s.brief).toBe([
    ...lines,
    `Before starting, read ${join("/c", "skills", "lo-obra-superpowers-test-driven-development", "SKILL.md")}`,
    `--- ${h} ---`,
    "a".repeat(5990) + "b".repeat(10),
    `(cut at 6000 characters: read ${h} for the rest)`,
  ].join("\n"));
  const short = launchSpec(run, p2, { claudeDir: "/c", inputs: { [h]: "## Changes\nx\n" } }).brief;
  expect(short).toContain(`--- ${h} ---\n## Changes\nx\n`);
  expect(short).not.toContain("cut at");
  expect(launchSpec(run, p2, { claudeDir: "/c", inputs: {} }).brief).toEndWith(`${h} (not written)`);
});

test("a report phase hands its report to the gateway: no report files of its own (Claude Code refuses them in subagents)", () => {
  const r = buildRun({ ...plan, phases: [{ key: "p1", kind: "report" as const, goal: "write REPORT.md", size: "S" as const, items: [], depends_on: [] }] }, { sid: "s", planId: "p", reg, now: 0, turn: 1 });
  const b = phaseBrief(r, r.phases[0]!, []).join("\n");
  expect(b).toContain("Do not write report files yourself");
  expect(b).toContain("report_markdown");
  expect(b).toContain("report_path");
  expect(b).not.toContain("handoff_path");
  expect(phaseBrief(run, p1, []).join("\n")).not.toContain("report_markdown");
});

test("a report brief follows the request's own sections; every brief carries the request, capped at 2000 characters", () => {
  const ph = [{ key: "p1", kind: "report" as const, goal: "write REPORT.md", size: "S" as const, items: [], depends_on: [] }];
  const r = buildRun({ ...plan, phases: ph }, { sid: "s", planId: "p", reg, now: 0, turn: 1, request: 'Write REPORT.md with a "Design" section' + "x".repeat(3000) });
  expect(r.request?.length).toBe(2000);
  const b = launchSpec(r, r.phases[0]!, { claudeDir: "/c", inputs: {} }).brief;
  expect(b).toContain("names sections or a structure for the report, use those");
  expect(b).toContain("unless the request's own headings already cover them");
  expect(b).toContain('with a "Design" section');
  expect(b).toContain(`"## Summary"`);
  const c = buildRun({ ...plan, phases: [{ ...ph[0]!, kind: "code" as const }] }, { sid: "s", planId: "p", reg, now: 0, turn: 1, request: "secret-ask" });
  // bench (inventory): a code phase given only the 160-character goal built the wrong API, so every phase gets the request.
  const cb = launchSpec(c, c.phases[0]!, { claudeDir: "/c", inputs: {} }).brief;
  expect(cb).toContain("secret-ask");
  expect(cb).not.toContain("names sections or a structure for the report");
});

test("skill paths are built with the platform separator; a report brief without a request has no line about it", () => {
  const b = launchSpec(run, p2, { claudeDir: "C:\\Users\\u\\.claude", inputs: {} }).brief;
  expect(b).toContain(`Before starting, read ${join("C:\\Users\\u\\.claude", "skills", "lo-obra-superpowers-test-driven-development", "SKILL.md")}`);
  const r = buildRun({ ...plan, phases: [{ key: "p1", kind: "report" as const, goal: "write REPORT.md", size: "S" as const, items: [], depends_on: [] }] }, { sid: "s", planId: "p", reg, now: 0, turn: 1 });
  expect(phaseBrief(r, r.phases[0]!, []).join("\n")).not.toContain("user's request");
});

test("a report phase requires the sections the request names, so the brief and the gate both use them", () => {
  const ph = [{ key: "p1", kind: "report" as const, goal: "write REPORT.md", size: "S" as const, items: [], depends_on: [] }];
  const req = "Build it. Phase 3 (report): write REPORT.md with the sections Summary, Design, Tests and Known issues.";
  const r = buildRun({ ...plan, phases: ph }, { sid: "s", planId: "p", reg, now: 0, turn: 1, request: req });
  expect(r.phases[0]!.handoff.required_sections).toEqual(["## Summary", "## Design", "## Tests", "## Known issues"]);
  expect(phaseBrief(r, r.phases[0]!, []).join("\n")).toContain('sections "## Summary", "## Design", "## Tests", "## Known issues"');
  // no list of sections in the request: the report policy's sections stay
  const d = buildRun({ ...plan, phases: ph }, { sid: "s", planId: "p", reg, now: 0, turn: 1, request: 'Write REPORT.md with a "Design" section' });
  expect(d.phases[0]!.handoff.required_sections).toContain("## Summary");
  expect(d.phases[0]!.handoff.required_sections).not.toContain("## Design");
});

test("a findings brief states the finding shape the gate checks (dogfood: a bughunt run failed twice on it)", () => {
  const r = buildRun({ ...plan, phases: [{ key: "p1", kind: "bughunt" as const, goal: "find bugs", size: "M" as const, items: [], depends_on: [] }] }, { sid: "s", planId: "p", reg, now: 0, turn: 1 });
  const b = phaseBrief(r, r.phases[0]!, []).join("\n");
  expect(b).toContain('each finding is {severity: "low"|"medium"|"high"|"critical", file, repro}');
});

test("a long handoff is cut at a line end", () => {
  const h = p1.handoff.path;
  const t = ("x".repeat(99) + "\n").repeat(70);
  const b = launchSpec(run, p2, { claudeDir: "/c", inputs: { [h]: t } }).brief;
  expect(b).toContain(`${"x".repeat(99)}\n(cut at`);
});

test("DOGFOOD #36/#44: a skill with a verified card is pasted into the brief; modes go in one line each", () => {
  const card = "Rules: 1. Write the failing test first. 2. Watch it fail. 3. Minimal code to pass.";
  const b = launchSpec(run, p2, { claudeDir: "/c", inputs: {}, cards: { "obra/superpowers/test-driven-development": card }, modes: [{ id: "ponytail", text: "Write the least code." }] }).brief;
  expect(b).toContain(card);
  expect(b).not.toContain("Before starting, read");
  expect(b).toContain("only if this card is not enough");
  expect(b).toContain("Mode ponytail: Write the least code.");
  const plain = launchSpec(run, p2, { claudeDir: "/c", inputs: {} }).brief;
  expect(plain).toContain(`Before starting, read ${join("/c", "skills", "lo-obra-superpowers-test-driven-development", "SKILL.md")}`);
});

test("DOGFOOD #46: a bug-hunt re-check runs one model down, reads the findings it checks, and looks only at what the fix changed", () => {
  const r = structuredClone(run);
  const hunt = { ...r.phases[1]!, key: "p2", kind: "bughunt" as const, model: "opus", effort: "high", read_only: true, handoff: { path: ".loadout/runs/x/p2-findings.md", required_sections: [] } };
  r.phases[1] = hunt;
  const { recheck } = spawnFix(r, hunt, { round: 1, escalate: false, summary: "x" });
  expect(recheck).toMatchObject({ model: "sonnet", effort: "medium" });
  expect(recheck.inputs).toContain(".loadout/runs/x/p2-findings.md");
  expect(recheck.goal).toContain("Confirm the findings are fixed");
  const tests = spawnFix(structuredClone(run), structuredClone(run).phases[1]!, { round: 1, escalate: false, summary: "x" }).recheck;
  expect(tests.model).toBe(run.phases[1]!.model); // a tests re-check re-runs the same tests on the same model
});

test("DOGFOOD #75: a clean re-check drops the fix phase the plan had for those findings; anything left keeps it", () => {
  const ph = (key: string, kind: any, depends_on: string[]) => ({ key, kind, goal: kind, size: "M" as const, items: [], depends_on });
  const make = (findings: unknown[]) => {
    const r = buildRun({ ...plan, phases: [ph("p1", "code", []), ph("p2", "bughunt", ["p1"]), ph("p3", "fix", ["p2"]), ph("p4", "report", ["p3"])] }, { sid: "s", planId: "p", reg, now: 0, turn: 1 });
    const { recheck } = spawnFix(r, r.phases[1]!, { round: 1, escalate: false, summary: "x" });
    recheck.result = { status: "success", summary: "s", findings: findings as never };
    dropRedundantFix(r, recheck);
    return r;
  };
  const clean = make([]);
  expect(clean.phases.map((p) => p.key)).toEqual(["p1", "p2", "p4", "fix1", "p2r1"]);
  expect(clean.phases.find((p) => p.key === "p4")!.depends_on).toEqual(["p2r1"]);
  expect(make([{ severity: "low", file: "a", repro: "b" }]).phases.some((p) => p.key === "p3")).toBe(true);
});

test("DOGFOOD #75: a planned phase that already holds the key fix1 keeps it; the loop's fix gets another", () => {
  const ph = (key: string, kind: any, depends_on: string[]) => ({ key, kind, goal: kind, size: "M" as const, items: [], depends_on });
  const r = buildRun({ ...plan, phases: [ph("fix1", "code", []), ph("p2", "tests", ["fix1"])] }, { sid: "s", planId: "p", reg, now: 0, turn: 1 });
  const { fix, recheck } = spawnFix(r, r.phases[1]!, { round: 1, escalate: false, summary: "x" });
  expect(new Set(r.phases.map((p) => p.key)).size).toBe(r.phases.length);
  expect(recheck.depends_on).toContain(fix.key);
});

test("DOGFOOD #76: every phase is told not to stop processes or delete files it did not start or create", () => {
  expect(phaseBrief(run, p1, []).join("\n")).toContain("Do not stop processes or delete files you did not start or create");
});

