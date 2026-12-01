import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { configCmd, secretsCmd } from "../../../src/cli/config";
import { defaults, loadSettings, parseSettings, setSetting } from "../../../src/core/settings";
import { buildRun } from "../../../src/core/runs/runner";
import { loadRegistry } from "../../../src/core/registry/load";

let home = "";
const prev = { h: process.env.LOADOUT_HOME };
let out: ReturnType<typeof spyOn>;
let err: ReturnType<typeof spyOn>;
const printed = () => out.mock.calls.map((c: unknown[]) => String(c[0])).join("");
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "cfg-"));
  process.env.LOADOUT_HOME = home;
  out = spyOn(process.stdout, "write").mockImplementation(() => true);
  err = spyOn(process.stderr, "write").mockImplementation(() => true);
});
afterEach(() => {
  out.mockRestore();
  err.mockRestore();
  if (prev.h === undefined) delete process.env.LOADOUT_HOME;
  else process.env.LOADOUT_HOME = prev.h;
  fs.rmSync(home, { recursive: true, force: true });
});

test("defaults, valid and invalid files", async () => {
  expect(defaults().fix_loop).toEqual({ max_rounds: 3, escalate_after: 2, severity_threshold: "medium" });
  expect((await loadSettings(home)).settings).toEqual(defaults());
  expect(parseSettings("models:\n  code:\n    model: opus\n").ok).toBe(true);
  const typo = parseSettings("modles: {}\n");
  expect(typo.ok).toBe(false);
  expect(parseSettings("models:\n  code:\n    model: gpt\n").ok).toBe(false);
  expect(parseSettings("fix_loop:\n  max_rounds: 99\n").ok).toBe(false);
  fs.writeFileSync(path.join(home, "config.yaml"), "fix_loop: {max_rounds: 99}\n");
  const l = await loadSettings(home);
  expect(l.warning).toContain("ignored");
  expect(l.settings).toEqual(defaults());
});

test("config set writes only valid values and rejects bad keys, prototype keys included", async () => {
  expect((await setSetting(home, "models.code.model", "opus")).ok).toBe(true);
  expect((await loadSettings(home)).settings.models.code).toEqual({ model: "opus" });
  expect((await setSetting(home, "fix_loop.max_rounds", "2")).ok).toBe(true);
  const before = fs.readFileSync(path.join(home, "config.yaml"), "utf8");
  expect((await setSetting(home, "fix_loop.max_rounds", "nine")).ok).toBe(false);
  expect((await setSetting(home, "nope.key", "1")).ok).toBe(false);
  expect((await setSetting(home, "__proto__.x", "1")).ok).toBe(false);
  expect(fs.readFileSync(path.join(home, "config.yaml"), "utf8")).toBe(before);
});

test("config CLI", async () => {
  expect(await configCmd(["set", "models.report.model", "sonnet"])).toBe(0);
  expect(await configCmd(["get", "models.report.model"])).toBe(0);
  expect(printed()).toContain("sonnet");
  expect(await configCmd(["set", "models.report.model", "gpt"])).toBe(2);
  expect(await configCmd(["validate"])).toBe(0);
  expect(await configCmd(["get"])).toBe(2);
});

test("models in config.yaml and +model: reach the run, +model wins", async () => {
  const reg = await loadRegistry("registry/items");
  const plan = { tier: "medium" as const, phases: [{ key: "p1", kind: "code" as const, goal: "g", size: "S" as const, items: [], depends_on: [] }, { key: "p2", kind: "tests" as const, goal: "g", size: "S" as const, items: [], depends_on: ["p1"] }], risk: [], reasons: {}, confidence: 0.9 };
  const settings = parseSettings("models:\n  code:\n    model: opus\n    effort: high\n  tests:\n    model: haiku\n");
  if (!settings.ok) throw new Error("bad");
  const r = buildRun(plan, { sid: "s", planId: "p", reg, now: 0, turn: 1, settings: settings.value, models: { tests: "sonnet" } });
  expect(r.phases.map((p) => [p.model, p.effort])).toEqual([["opus", "high"], ["sonnet", "medium"]]);
});

test("secrets: values come from stdin, are never printed without --reveal, names are listed", async () => {
  const stdin = async () => "s3cret-value\nignored";
  const store = new Map<string, string>();
  const fake = () => ({ name: "libsecret" as const, get: async (k: string) => store.get(k), set: async (k: string, v: string) => void store.set(k, v), delete: async (k: string) => void store.delete(k) });
  try {
    expect(await secretsCmd(["set", "TEST_KEY_X"], fake, stdin)).toBe(0);
    expect(printed()).not.toContain("s3cret");
    expect(await secretsCmd(["get", "TEST_KEY_X"], fake)).toBe(0);
    expect(printed()).toContain("TEST_KEY_X is set");
    expect(printed()).not.toContain("s3cret");
    expect(await secretsCmd(["get", "TEST_KEY_X", "--reveal"], fake)).toBe(0);
    expect(printed()).toContain("s3cret-value");
    expect(await secretsCmd(["list"], fake)).toBe(0);
    expect(printed()).toContain("TEST_KEY_X");
    expect(await secretsCmd(["rm", "TEST_KEY_X"], fake)).toBe(0);
    expect(await secretsCmd(["get", "TEST_KEY_X"], fake)).toBe(1);
    expect(await secretsCmd(["set", "bad key"], fake, stdin)).toBe(2);
  } finally {}
});

test("config unset and get of unknown keys", async () => {
  await configCmd(["set", "models.code.model", "opus"]);
  expect(await configCmd(["unset", "models.code.model"])).toBe(0);
  expect(await configCmd(["unset", "models.code.model"])).toBe(2);
  expect(await configCmd(["get", "models.cod.model"])).toBe(1);
  // a hand-broken file can still be repaired key by key with unset, and set explains instead of crashing
  fs.writeFileSync(path.join(home, "config.yaml"), "models: [unclosed\n");
  expect((await setSetting(home, "fix_loop.max_rounds", "2")).ok).toBe(false);
});
