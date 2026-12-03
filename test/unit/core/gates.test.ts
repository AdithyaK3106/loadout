import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fixedGate, handoffPath, inside } from "../../../src/core/runs/gates";
import type { PhaseState } from "../../../src/core/runs/store";

const dirs: string[] = [];
const proj = () => { const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "gates-"))); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const phase = (o: Partial<PhaseState> = {}): PhaseState => ({ key: "p1", kind: "code", goal: "g", model: "m", effort: "e", read_only: false, depends_on: [], runs_in: "subagent", skills: [], agent: "a", handoff: { path: ".loadout/h.md", required_sections: ["## Changes", "## How to run"] }, status: "running", attempts: 1, gate_failures: 0, ...o });

test("inside: the root itself and children are inside; parents and siblings are not", () => {
  const r = path.resolve("/a/b");
  expect(inside(r, path.resolve("/a/b/c/d"))).toBe(true);
  expect(inside(r, r)).toBe(true);
  expect(inside(r, path.resolve("/a"))).toBe(false);
  expect(inside(r, path.resolve("/a/bc"))).toBe(false);
  expect(inside(r, path.resolve("/a/b/../x"))).toBe(false);
});

test("handoffPath: LO-203 for a path that leaves the project, lexically or through a symlink", async () => {
  const p = proj();
  const out = proj();
  expect(await handoffPath(p, "sub/h.md")).toBe(path.join(p, "sub", "h.md"));
  await expect(handoffPath(p, "../x.md")).rejects.toMatchObject({ code: "LO-203" });
  await expect(handoffPath(p, path.join(out, "x.md"))).rejects.toMatchObject({ code: "LO-203" });
  if (process.platform !== "win32") {
    fs.symlinkSync(out, path.join(p, "link"));
    await expect(handoffPath(p, "link/h.md")).rejects.toMatchObject({ code: "LO-203" });
  }
});

test("fixedGate: a failed phase, a research phase and a phase with no required sections", async () => {
  const p = proj();
  expect(await fixedGate(p, phase(), { status: "failed" })).toEqual(["status is failed, not success"]);
  expect(await fixedGate(p, phase({ kind: "research" }), { status: "success" })).toEqual([]);
  expect(await fixedGate(p, phase({ handoff: { path: "h.md", required_sections: [] } }), { status: "success" })).toEqual([]);
});

test("fixedGate: a read-only phase must list findings, each with severity, file and repro", async () => {
  const p = proj();
  const ro = phase({ read_only: true });
  expect(await fixedGate(p, ro, { status: "success" })).toEqual(["findings (an empty list must be explicit)"]);
  expect(await fixedGate(p, ro, { status: "success", findings: [] })).toEqual([]);
  const good = { severity: "high", file: "a.ts", repro: "run it" } as never;
  expect(await fixedGate(p, ro, { status: "success", findings: [good, { severity: "bad", file: "a", repro: "r" } as never, { severity: "low", file: "a" } as never] })).toHaveLength(2);
});

test("fixedGate: the handoff file must exist, be the planned one and hold every required section", async () => {
  const p = proj();
  const ph = phase();
  expect(await fixedGate(p, ph, { status: "success" })).toEqual([`handoff file ${ph.handoff.path}`]);
  fs.mkdirSync(path.join(p, ".loadout"));
  fs.writeFileSync(path.join(p, ".loadout", "h.md"), "## Changes\nx\n");
  expect(await fixedGate(p, ph, { status: "success" })).toEqual([`section "## How to run" in .loadout/h.md`]);
  expect(await fixedGate(p, ph, { status: "success", handoff_path: "other.md" })).toEqual([`handoff file must be ${ph.handoff.path}`]);
  fs.writeFileSync(path.join(p, ".loadout", "h.md"), "## Changes\nx\n## How to run\ny\n");
  expect(await fixedGate(p, ph, { status: "success" })).toEqual([]);
  await expect(fixedGate(p, ph, { status: "success", handoff_path: "../h.md" })).rejects.toMatchObject({ code: "LO-203" });
});
