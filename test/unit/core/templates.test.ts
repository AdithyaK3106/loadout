import { expect, test } from "bun:test";
import { activationSummary, routingInstruction } from "../../../src/core/templates";

const base = {
  planId: "p1",
  tier: "full",
  skills: [{ name: "tdd", path: "/a/tdd/SKILL.md" }],
  lowConfidence: false,
  fallback: false,
  warnings: [] as string[],
};

test("routingInstruction gives the exact scout instruction", () => {
  expect(routingInstruction("req-123")).toBe(
    '[loadout] New task. Before editing anything, run the loadout-scout agent with prompt "request_id=req-123" and run_in_background set to false (wait for it; do not poll or sleep).',
  );
  expect(routingInstruction("x".repeat(64)).length).toBeLessThanOrEqual(600);
});

test("activationSummary renders the exact text for a normal plan", () => {
  expect(activationSummary(base)).toBe(
    [
      "[loadout] Plan p1 applied (full).",
      "Skills (invoke with the Skill tool, or Read the file if the skill isn't found):",
      "  tdd → /a/tdd/SKILL.md",
      "Now: use the skill(s) above for this task.",
    ].join("\n"),
  );
});

test("activationSummary marks keyword fallback, shows warnings before the last line", () => {
  const out = activationSummary({ ...base, fallback: true, warnings: ["scout offline"] });
  expect(out.split("\n")[0]).toBe("[loadout] Plan p1 applied (full, keyword fallback).");
  expect(out.split("\n").slice(-2)).toEqual(["Note: scout offline", "Now: use the skill(s) above for this task."]);
});

test("activationSummary gives the low-confidence text and no skill list", () => {
  const out = activationSummary({ ...base, lowConfidence: true, skills: [] });
  expect(out).toBe(
    [
      "[loadout] Plan p1 applied (full).",
      "No add-on clearly fits this task; continue normally.",
      "Now: do the task here.",
    ].join("\n"),
  );
});

test("activationSummary caps at 1500 chars and reports the hidden skills", () => {
  const skills = Array.from({ length: 40 }, (_, i) => ({
    name: `skill-${i}`,
    path: `/library/${"p".repeat(105)}/${i}/SKILL.md`,
  }));
  const out = activationSummary({ ...base, skills });
  expect(out.length).toBeLessThanOrEqual(1500);
  const lines = out.split("\n");
  const shown = lines.filter((l) => l.startsWith("  ") && l.includes(" → ")).length;
  expect(shown).toBeGreaterThan(0);
  expect(lines).toContain(`  +${40 - shown} more (see mcp__loadout__loadout_status)`);
  expect(lines.at(-1)).toBe("Now: use the skill(s) above for this task.");
});

test("activationSummary caps long warnings in both branches and keeps the last line", () => {
  const warnings = Array.from({ length: 20 }, (_, i) => `w${i}-${"x".repeat(300)}`);
  for (const lowConfidence of [false, true]) {
    const out = activationSummary({ ...base, lowConfidence, warnings });
    expect(out.length).toBeLessThanOrEqual(1500);
    expect(out.endsWith(lowConfidence ? "Now: do the task here." : "Now: use the skill(s) above for this task.")).toBe(true);
  }
});

test("activationSummary keeps 5 warnings at most, each cut to 120 chars with an ellipsis", () => {
  const warnings = Array.from({ length: 7 }, (_, i) => `w${i}-${"x".repeat(300)}`);
  const lines = activationSummary({ ...base, warnings }).split("\n");
  const notes = lines.filter((l) => l.startsWith("Note: "));
  expect(notes).toHaveLength(6);
  expect(notes[0]).toBe(`Note: ${warnings[0].slice(0, 119)}…`);
  expect(notes[0].length).toBe("Note: ".length + 120);
  expect(notes[5]).toBe("Note: +2 more warnings");
});

test("activationSummary has no free-text input, so reasons never reach the output", () => {
  // @ts-expect-error reasons is not part of the summary input type
  const out = activationSummary({ ...base, reasons: "SECRET free text" });
  expect(out).not.toContain("SECRET");
});

test("activationSummary hard-truncates to 1500 when the fixed parts alone are too long", () => {
  const out = activationSummary({ ...base, planId: "p".repeat(2000), skills: [] });
  expect(out.length).toBe(1500);
  expect(out.endsWith("\nNow: do the task here.")).toBe(true);
});

test("activationSummary with no skills and normal confidence keeps the plain last line", () => {
  expect(activationSummary({ ...base, skills: [] }).split("\n").at(-1)).toBe("Now: do the task here.");
});

test("activationSummary hard-truncation keeps the skill last line too", () => {
  const out = activationSummary({ ...base, planId: "p".repeat(2000) });
  expect(out.length).toBe(1500);
  expect(out.endsWith("\nNow: use the skill(s) above for this task.")).toBe(true);
});

test("activationSummary lists agents by name and stays within the cap", () => {
  const base = { planId: "pl_1", tier: "small", skills: [], lowConfidence: false, fallback: false, warnings: [] };
  const t = activationSummary({ ...base, agents: [{ name: "lo-a" }, { name: "lo-b" }] });
  expect(t).toContain("Agents (launch with the Agent tool, subagent_type = name): lo-a, lo-b");
  expect(t).toContain("use the agent(s) above");
  expect(activationSummary({ ...base, agents: Array.from({ length: 2 }, () => ({ name: "x".repeat(900) })) }).length).toBeLessThanOrEqual(1500);
  expect(activationSummary({ ...base, lowConfidence: true, agents: [{ name: "lo-a" }] })).not.toContain("lo-a");
});

test("skills plus agents close with an instruction naming both", () => {
  const t = activationSummary({ planId: "pl_1", tier: "small", skills: [{ name: "lo-s", path: "/p" }], agents: [{ name: "lo-a" }], lowConfidence: false, fallback: false, warnings: [] });
  expect(t.split("\n").pop()).toBe("Now: use the skill(s) and agent(s) above for this task.");
});
