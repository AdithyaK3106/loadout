import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { statsCmd } from "../../../src/cli/stats";
import { aggregate, formatReport, readEvents, type Ev } from "../../../src/core/stats";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const T = Date.UTC(2026, 10, 22, 12);
const ev = (sid: string, kind: string, data: Record<string, unknown> = {}): Ev => ({ v: 1, ts: new Date(T).toISOString(), sid, kind, data });

const sample = (): Ev[] => [
  ev("s1", "route", { words: 9 }), ev("s1", "plan", { items: ["obra/superpowers/test-driven-development"] }),
  ev("s1", "activate", { skills: ["obra/superpowers/test-driven-development", "engineering/testing-strategy"], agents: [], modes: ["ponytail"] }),
  ev("s1", "tool", { tool: "Skill", name: "lo-obra-superpowers-test-driven-development", loadout: true, planned: true }),
  ev("s1", "tool", { tool: "Skill", name: "frontend-design", loadout: false, planned: false }),
  ev("s1", "request", { words: 4, activated: [], candidates: [] }),
  ev("s2", "skip", { reason: "followup" }), ev("s2", "skip", { reason: "raw" }), ev("s2", "fallback", { items: [] }),
  ev("s2", "override", { force: ["x"] }), ev("s2", "guard", { reason: "Run loadout-scout first" }),
  ev("s2", "run", { run_id: "r1", phases: ["p1"] }), ev("s2", "run", { run_id: "r1", status: "completed" }),
];

test("aggregate counts prompts, plans, runs, misses, guard blocks and add-on use", () => {
  const r = aggregate(sample());
  expect(r.sessions).toBe(2);
  expect(r.prompts).toEqual({ routed: 1, skipped: { followup: 1, raw: 1 } });
  expect(r.plans).toEqual({ scout: 1, fallback: 1 });
  expect(r.runs).toEqual({ started: 1, completed: 1, failed: 0, cancelled: 0 });
  expect(r.misses).toEqual({ requests: 1, unplannedCalls: 1, overrides: 1, fallbacks: 1, neverUsed: 1 }); // testing-strategy was activated, never called; modes are text
  expect(r.items.find((i) => i.id === "obra/superpowers/test-driven-development")).toEqual({ id: "obra/superpowers/test-driven-development", activated: 1, used: 1 });
  expect(r.guard).toEqual({ denies: 1, byReason: { "Run loadout-scout first": 1 } });
  expect(r.unplanned).toEqual([{ name: "frontend-design", calls: 1 }]);
});

test("error events are counted by reason, apart from guard blocks (dogfood #24)", () => {
  const r = aggregate([ev("s", "error", { reason: "launch effort differs", phase: "p1" }), ev("s", "error", { kind: "model_unavailable", model: "x" })]);
  expect(r.errors).toEqual({ "launch effort differs": 1, model_unavailable: 1 });
  expect(r.guard.denies).toBe(0);
  expect(formatReport(r, 7)).toContain("errors: 1 launch effort differs, 1 model_unavailable");
});

test("empty input is a calm report", () => {
  const text = formatReport(aggregate([]), 7);
  expect(text).toContain("0 session(s)");
  expect(text).toContain("0 routed");
});

test("readEvents reads the window, skips torn lines and bad days", async () => {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), "st-"));
  dirs.push(h);
  for (const [day, lines] of [["2026-11-22", [JSON.stringify(ev("a", "route")), "{torn"]], ["2026-11-01", [JSON.stringify(ev("b", "route"))]], ["junk", ["x"]]] as const) {
    fs.mkdirSync(path.join(h, "events", day), { recursive: true });
    fs.writeFileSync(path.join(h, "events", day, "x.jsonl"), lines.join("\n") + "\n");
  }
  expect((await readEvents(h, 7, T)).map((e) => e.sid)).toEqual(["a"]);
  expect((await readEvents(h, 30, T)).map((e) => e.sid)).toEqual(["b", "a"]);
});

test("the CLI prints a report, json on request, and rejects bad options", async () => {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), "st-"));
  dirs.push(h);
  const prev = process.env.LOADOUT_HOME;
  process.env.LOADOUT_HOME = h;
  const out: string[] = [];
  const w = process.stdout.write.bind(process.stdout);
  const e = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((s: string) => (out.push(String(s)), true)) as never;
  process.stderr.write = (() => true) as never;
  try {
    expect(await statsCmd([])).toBe(0);
    expect(await statsCmd(["--json", "--days", "3"])).toBe(0);
    expect(JSON.parse(out.at(-1)!).sessions).toBe(0);
    expect(await statsCmd(["--days", "x"])).toBe(2);
    expect(await statsCmd(["--wat"])).toBe(2);
  } finally {
    process.stdout.write = w;
    process.stderr.write = e;
    if (prev === undefined) delete process.env.LOADOUT_HOME;
    else process.env.LOADOUT_HOME = prev;
  }
});
