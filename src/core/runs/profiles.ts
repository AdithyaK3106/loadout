import type { PhaseKind, Registry } from "../types";

// ARCH §7.8. The process pieces a profile attaches to each phase kind. Only pieces that exist in the registry are used.
export type Profile = "quick" | "standard" | "strict" | "spec";
export const PROFILES: readonly Profile[] = ["quick", "standard", "strict", "spec"];
const RISKY = new Set(["auth", "payments", "migration", "deletion", "security", "data-loss"]);
const SP = (n: string) => `obra/superpowers/${n}`;
const VERIFY = SP("verification-before-completion");

const STANDARD: Partial<Record<PhaseKind, string[]>> = {
  architecture: [SP("writing-plans")],
  code: [SP("executing-plans"), VERIFY],
  tests: [VERIFY],
  bughunt: [SP("requesting-code-review")],
  fix: [SP("systematic-debugging"), VERIFY],
};
// strict adds test-first to code and fix. (The speckit and bmad pieces of `spec` are not in the registry yet, so spec equals standard for now.)
const STRICT: Partial<Record<PhaseKind, string[]>> = { ...STANDARD, code: [SP("test-driven-development"), VERIFY], fix: [SP("test-driven-development"), SP("systematic-debugging")] }; // two pieces at most: test-first and the completion check beat the plan-runner
const TABLE: Record<Profile, Partial<Record<PhaseKind, string[]>>> = { quick: {}, standard: STANDARD, strict: STRICT, spec: STANDARD };

// §7.2 step 3: forced profile wins; risk switches strict on; otherwise standard. Small work has no run, so no profile here.
export function chooseProfile(o: { forced?: Profile; risk: readonly string[] }): { profile: Profile; reason: string } {
  if (o.forced) return { profile: o.forced, reason: "forced" };
  const hit = o.risk.filter((r) => RISKY.has(r));
  if (hit.length) return { profile: "strict", reason: `risk: ${hit.join(", ")}` };
  return { profile: "standard", reason: "default" };
}

// At most 2 process pieces per phase (§7.2 step 5), and only ones the registry has.
export const piecesFor = (profile: Profile, kind: PhaseKind, reg: Registry): string[] =>
  (TABLE[profile][kind] ?? []).filter((id) => ["piece", "skill"].includes(reg.items.get(id)?.type ?? "")).slice(0, 2);

export const TEST_FIRST = "Strict test-first: before you edit any source file, write the test for it (allowed in this phase), run the test command and let it fail; edits to source are refused until a test run has failed. Keep the output as evidence.";
