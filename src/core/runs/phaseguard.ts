import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, posix, relative, resolve, sep } from "node:path";
import { allowedAreas, bashTargets, classify, targetOf, WRITE_TOOLS } from "./areas";
import { inside } from "./gates";
import type { PhaseState } from "./store";

// ARCH §7.4 rules 6 and 7, for a subagent bound to a phase. Pure: the gateway keeps the state.
export interface PhaseGuardCtx { projectDir: string; phase: PhaseState; runId: string; profile?: string; hasTestRunner: boolean; scratch?: string }
// `release` says which counter may let a repeated denial through (a hard denial never is).
export type PhaseVerdict = { kind: "none" } | { kind: "deny"; reason: string; release?: "test_first" | "area" };

// DOGFOOD #20/#35: Claude Code's session scratchpad (<tmp>/claude-<uid>/...) is for probe scripts, so any phase may write there.
const TMP = (() => { try { return realpathSync.native(tmpdir()); } catch { return tmpdir(); } })();
const scratch = (abs: string) => [TMP, tmpdir()].some((t) => inside(t, abs) && relative(t, abs).split(sep)[0]!.startsWith("claude-") && relative(t, abs).includes(sep));

// DOGFOOD #74: the run's own scratch folder. Its path comes from run.json, a file in the project, so only <tmp>/loadout-<run>-* counts.
const runScratch = (c: PhaseGuardCtx) => (c.scratch && dirname(c.scratch) === TMP && basename(c.scratch).startsWith(`loadout-${c.runId}-`) ? c.scratch : undefined);
// targetOf resolves links, so a link in the folder that points elsewhere is not "in" it.
const inScratch = (abs: string, c: PhaseGuardCtx) => !!runScratch(c) && targetOf(runScratch(c)!, { file_path: abs })?.rel !== undefined;

// `cd <scratch> && ...` with no other cd: relative targets are in the folder. `&&` only, so a failed cd writes nothing.
function bashBase(command: string, c: PhaseGuardCtx): string | undefined {
  const m = /^\s*cd\s+("[^"]+"|'[^']+'|[^\s;&|]+)\s*&&/.exec(command);
  const dir = runScratch(c);
  if (!m || !dir || resolve(m[1]!.replace(/^["']|["']$/g, "")) !== dir) return undefined;
  return /(^|[\s;&|(])(cd|pushd|popd)(\s|$)/.test(command.slice(m[0].length)) ? undefined : dir;
}

export const MAX_SOFT_BLOCKS = 2; // like the gates: block twice, then let it through (and say so) rather than deadlock

function check(file: unknown, key: "file_path" | "path", c: PhaseGuardCtx): PhaseVerdict {
  const allowed = allowedAreas(c.phase.kind);
  if (allowed === undefined) return { kind: "none" };
  const t = targetOf(c.projectDir, { [key]: file });
  if (!t) return { kind: "none" };
  if (t.outside && inScratch(resolve(c.projectDir, String(file)), c)) return { kind: "none" };
  if (t.outside && scratch(resolve(c.projectDir, String(file)))) return { kind: "none" };
  if (t.outside) return { kind: "deny", reason: `outside the project: phase ${c.phase.key} (${c.phase.kind}) may only write inside it` };
  const area = classify(t.rel!);
  if (area === "git") return { kind: "deny", reason: "the .git folder is never written by a phase" };
  if (area === "run") {
    // Only the phase's own handoff files: never run.json (it holds the run's state) or another phase's files.
    const rel = t.rel!.split("\\").join("/");
    const dir = posix.join(".loadout", "runs", c.runId);
    const own = rel === c.phase.handoff.path || (posix.dirname(rel) === dir && posix.basename(rel).startsWith(`${c.phase.key}-`) && posix.basename(rel) !== "run.json");
    return own && allowed.includes("run") ? { kind: "none" } : { kind: "deny", reason: `loadout's own files are off limits: ${c.phase.key} may write ${c.phase.handoff.path || "its handoff"} only` };
  }
  if (!allowed.includes(area)) return { kind: "deny", reason: `outside phase write area: ${c.phase.key} (${c.phase.kind}) may write ${allowed.filter((a) => a !== "run").join(", ") || "nothing but its handoff"}, not ${area} (${t.rel})`, release: "area" };
  if (c.profile === "strict" && c.hasTestRunner && (c.phase.kind === "code" || c.phase.kind === "fix") && area === "src" && !c.phase.red) {
    return { kind: "deny", reason: "strict test-first: not blocked for good, do this first. 1) Write the test for this change in a tests folder or a *_test / test_* / *.test.* file (that is allowed in this phase). 2) Run the project's test command and let it fail. 3) Then edit the source file again.", release: "test_first" };
  }
  return { kind: "none" };
}

export function phaseGuard(tool: string, toolInput: unknown, c: PhaseGuardCtx): PhaseVerdict {
  const i = (toolInput && typeof toolInput === "object" ? toolInput : {}) as Record<string, unknown>;
  if (WRITE_TOOLS.test(tool)) return check([i.file_path, i.notebook_path, i.path].find((x) => typeof x === "string" && x), "file_path", c);
  if (tool === "Bash" && typeof i.command === "string") {
    // Best effort: the files a command visibly writes. A script or `python -c` is not seen.
    const base = bashBase(i.command, c);
    for (const f of bashTargets(i.command)) {
      const v = check(base ? resolve(base, f) : f, "file_path", c);
      if (v.kind === "deny") return v;
    }
  }
  return { kind: "none" };
}

// A write to the tests area (a test was written in this phase).
export const writesTests = (tool: string, toolInput: unknown, projectDir: string): boolean => {
  const i = (toolInput && typeof toolInput === "object" ? toolInput : {}) as Record<string, unknown>;
  const files = WRITE_TOOLS.test(tool) ? [i.file_path, i.notebook_path, i.path].filter((x): x is string => typeof x === "string") : tool === "Bash" && typeof i.command === "string" ? bashTargets(i.command) : [];
  return files.some((f) => {
    const t = targetOf(projectDir, { file_path: f });
    return !!t?.rel && classify(t.rel) === "tests";
  });
};
