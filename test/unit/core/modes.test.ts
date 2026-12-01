import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MAX_MODE_CHARS, modeTexts } from "../../../src/core/activators/modes";
import { loadRegistry } from "../../../src/core/registry/load";
import { expandPlan } from "../../../src/core/planner/expand";
import { validatePlan } from "../../../src/core/planner/validate";
import { activationSummary } from "../../../src/core/templates";
import type { IntentPlan } from "../../../src/core/types";

const reg = await loadRegistry(path.resolve(import.meta.dir, "../../../registry/items"));
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
const ph = (kind = "task") => ({ key: "p1", kind, goal: "do it", size: "S", items: [], depends_on: [] });
const plan = (modes: Record<string, string> | undefined, kind = "task", extra = {}) =>
  ({ tier: "small", phases: [ph(kind)], modes, risk: [], reasons: {}, confidence: 0.9, ...extra }) as unknown as IntentPlan;

describe("registry", () => {
  test("seed modes load and reach the index with code m", () => {
    expect(reg.items.get("ponytail")?.type).toBe("mode");
    expect(reg.index.filter((e) => e[1] === "o").map((e) => e[0]).sort()).toEqual(["caveman", "ponytail"]);
    expect(reg.warnings).toEqual([]);
  });
});

describe("validatePlan modes", () => {
  test("known mode ok", () => expect(validatePlan(plan({ ponytail: "on" }), reg).ok).toBe(true));
  test("an unknown id is rejected", () => {
    const r = validatePlan(plan({ nope: "on" }), reg);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.details[0]!.path).toBe("modes.nope");
  });
  // An older scout file called MCP servers "m" and may still put one under modes: that is ignored, it does not fail the whole plan.
  test("a known id that is not a mode is tolerated and ignored", () => {
    expect(validatePlan(plan({ "upstash/context7": "on" }), reg).ok).toBe(true);
  });
});

describe("expandPlan modes", () => {
  test("on modes are returned, off ones are not", () => {
    expect(expandPlan(plan({ ponytail: "on", caveman: "off" }), reg).modes).toEqual(["ponytail"]);
  });
  test("caveman is dropped for a report first phase", () => {
    const r = expandPlan(plan({ caveman: "on", ponytail: "on" }, "report", { tier: "big" }), reg);
    expect(r.modes).toEqual(["ponytail"]);
  });
  test("cap 2 with a warning", () => {
    const m = new Map(reg.items);
    for (const n of ["m1", "m2", "m3"]) m.set(n, { ...reg.items.get("ponytail")!, id: n });
    const r = expandPlan(plan({ m1: "on", m2: "on", m3: "on" }), { ...reg, items: m });
    expect(r.modes).toEqual(["m1", "m2"]);
    expect(r.warnings).toContain("only 2 of 3 modes activated (cap 2)");
  });
  test("low confidence drops modes", () => expect(expandPlan(plan({ ponytail: "on" }, "task", { confidence: 0.3 }), reg).modes).toEqual([]));
  test("no modes key", () => expect(expandPlan(plan(undefined), reg).modes).toEqual([]));
});

describe("modeTexts", () => {
  const mk = () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "mode-"));
    dirs.push(home);
    fs.mkdirSync(path.join(home, "library"));
    return home;
  };
  test("reads the text file from the library", async () => {
    const home = mk();
    fs.copyFileSync("test/fixtures/library/ponytail.md", path.join(home, "library", "ponytail.md"));
    const [t] = await modeTexts(["ponytail"], reg, home);
    expect(t).toMatchObject({ id: "ponytail" });
    expect(t!.text).toContain("least code");
  });
  test("long text is cut to the cap", async () => {
    const home = mk();
    fs.writeFileSync(path.join(home, "library", "ponytail.md"), "x".repeat(900));
    const [t] = await modeTexts(["ponytail"], reg, home);
    expect(t!.text.length).toBe(MAX_MODE_CHARS);
  });
  test("missing file with no inline mode_text is skipped", async () => {
    const bare = { ...reg.items.get("ponytail")!, activation: { mode: { kind: "inject", text_file: "ponytail.md" } } };
    expect(await modeTexts(["ponytail"], { ...reg, items: new Map([["ponytail", bare]]) }, mk())).toEqual([]);
  });
  test("a text_file that escapes the library is refused", async () => {
    const home = mk();
    const evil = { ...reg.items.get("ponytail")!, activation: { mode: { kind: "inject", text_file: "../secret.txt" } } };
    fs.writeFileSync(path.join(home, "secret.txt"), "secret");
    expect(await modeTexts(["ponytail"], { ...reg, items: new Map([["ponytail", evil]]) }, home)).toEqual([]);
  });
});

describe("activationSummary modes", () => {
  const base = { planId: "pl_1", tier: "small", skills: [], lowConfidence: false, fallback: false, warnings: [] };
  test("renders Modes on lines and counts toward the cap", () => {
    const t = activationSummary({ ...base, modes: [{ id: "ponytail", text: "less code" }] });
    expect(t).toContain("Modes on: ponytail — less code");
    const big = activationSummary({ ...base, skills: Array.from({ length: 30 }, (_, i) => ({ name: `lo-s${i}`, path: "/p".repeat(40) })), modes: [{ id: "a", text: "y".repeat(300) }, { id: "b", text: "z".repeat(300) }] });
    expect(big.length).toBeLessThanOrEqual(1500);
    expect(big).toContain("y".repeat(300));
  });
  test("modes alone still count as an activation", () => {
    expect(activationSummary({ ...base, modes: [{ id: "p", text: "t" }] })).not.toContain("No add-on clearly fits");
  });
});

describe("review fixes", () => {
  test("an unknown id set to off does not invalidate the plan", () => expect(validatePlan(plan({ terse: "off" }), reg).ok).toBe(true));
  test("suppress_phases comes from registry data", () => {
    const m = new Map(reg.items);
    m.set("ponytail", { ...reg.items.get("ponytail")!, activation: { mode: { kind: "inject", text_file: "ponytail.md", suppress_phases: ["code"] } } });
    expect(expandPlan(plan({ ponytail: "on" }, "code", { tier: "small" }), { ...reg, items: m }).modes).toEqual([]);
  });
  test("a symlink out of the library is refused", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "mode-"));
    dirs.push(home);
    fs.mkdirSync(path.join(home, "library"));
    fs.writeFileSync(path.join(home, "secret.txt"), "secret");
    fs.symlinkSync(path.join(home, "secret.txt"), path.join(home, "library", "ponytail.md"));
    expect(await modeTexts(["ponytail"], reg, home)).toEqual([]);
  });
  test("modes-only summary has no empty Skills header", () => {
    const t = activationSummary({ planId: "pl_1", tier: "small", skills: [], lowConfidence: false, fallback: false, warnings: [], modes: [{ id: "p", text: "t" }] });
    expect(t).not.toContain("Skills (");
    expect(t).toContain("Modes on: p — t");
  });
});

describe("DOGFOOD #36: mode text ships in the registry item", () => {
  test("caveman and ponytail have inline text, read without any library file", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "modes-"));
    dirs.push(home);
    const t = await modeTexts(["caveman", "ponytail"], reg, home);
    expect(t.map((x) => x.id)).toEqual(["caveman", "ponytail"]);
    for (const x of t) expect(x.text.length).toBeGreaterThan(40);
    for (const x of t) expect(x.text.length).toBeLessThanOrEqual(MAX_MODE_CHARS);
  });
});

test("phaseModeIds: only registry modes, minus those suppressed for the phase kind", async () => {
  const { phaseModeIds } = await import("../../../src/core/activators/modes");
  expect(phaseModeIds("fix", ["caveman", "ponytail", "superpowers", "ponytail"], reg)).toEqual(["caveman", "ponytail"]);
  expect(phaseModeIds("report", ["caveman", "ponytail"], reg)).toEqual(["ponytail"]);
});
