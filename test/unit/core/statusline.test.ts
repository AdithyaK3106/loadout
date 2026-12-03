import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { renderStatus, runWrapped, statusline } from "../../../src/core/statusline";
import { loadSession, saveSession, type SessionState } from "../../../src/core/state/session";
import { realOs } from "../../../src/platform/paths";

const live = () => true;
const dead = () => false;
const base = (over: Partial<SessionState> = {}): SessionState => ({
  schema_version: 1, session_id: "sess-AAAA1111", gateway_pid: 1, project_dir: "/p", needs_scout: false, guard_fired: false,
  active: { skills: [], agents: [], modes: [] }, vocab: [], cron_prompts: [], tool_callers: {}, warnings: [], ...over,
});
const plan = (over = {}) => ({ plan_id: "pl_1", tier: "small", confidence: 0.9, fallback: false, low_confidence: false, applied: [], dropped: [], warnings: [], ...over });
const U = { ascii: false, alive: live };
const USAGE = { context_window: { used_percentage: 41.2 }, rate_limits: { five_hour: { used_percentage: 23 } } };

describe("spend on the status line (SIMPLIFY §3, §8)", () => {
  test("month-to-date spend, and the paused state", () => {
    expect(renderStatus({}, undefined, { ...U, spend: { spent: 1.234, hit: false } })).toBe("lo idle │ $1.23 this month");
    expect(renderStatus({}, base(), { ...U, spend: { spent: 10, hit: true } })).toBe("lo idle │ paused: spend cap │ $10.00 this month");
  });
});

describe("renderStatus", () => {
  test("idle, routing, planned", () => {
    expect(renderStatus({}, undefined, U)).toBe("lo idle");
    expect(renderStatus(USAGE, undefined, U)).toBe("lo idle │ ctx 41% · 5h 23%");
    expect(renderStatus({}, base({ needs_scout: true }), U)).toBe("lo routing");
    const s = base({ last_plan: plan(), active: { skills: ["obra/superpowers/test-driven-development"], agents: ["a/rev"], modes: ["ponytail"] } });
    expect(renderStatus(USAGE, s, U)).toBe("lo small │ test-driven-development · rev · ponytail │ ctx 41% · 5h 23%");
  });
  test("more than three items shows +N", () => {
    const s = base({ last_plan: plan(), active: { skills: ["a/1", "a/2", "a/3", "a/4", "a/5"] } });
    expect(renderStatus({}, s, U)).toBe("lo small │ 1 · 2 · 3 +2");
  });
  test("fallback and integrity warnings", () => {
    expect(renderStatus({}, base({ last_plan: plan({ fallback: true }) }), U)).toBe("lo small │ ⚠ scout fallback");
    expect(renderStatus({}, base({ last_plan: plan({ warnings: ["integrity: x (content changed since build)"] }) }), U)).toBe("lo small │ ⚠ integrity");
  });
  test("a dead gateway reads offline", () => expect(renderStatus(USAGE, base({ last_plan: plan() }), { ascii: false, alive: dead })).toBe("lo ⚠ offline"));
  test("ascii mode has no special characters", () => {
    const t = renderStatus(USAGE, base({ last_plan: plan({ fallback: true }), active: { skills: ["a/b"] } }), { ascii: true, alive: live });
    expect(t).toBe("lo small | b | ! scout fallback | ctx 41% · 5h 23%".replace("·", "·"));
    expect(renderStatus({}, base(), { ascii: true, alive: dead })).toBe("lo ! offline");
  });
  test("a long line drops segments from the right but keeps lo and the tier", () => {
    const long = base({ last_plan: plan(), active: { skills: ["x/" + "n".repeat(60), "x/" + "m".repeat(60)] } });
    const t = renderStatus(USAGE, long, U);
    expect(t.length).toBeLessThanOrEqual(120);
    expect(t.startsWith("lo small")).toBe(true);
    expect(t).not.toContain("ctx");
  });
  test("odd input never throws", () => {
    for (const bad of [null, "x", 5, { context_window: "no" }, { rate_limits: { five_hour: { used_percentage: "n" } } }]) expect(() => renderStatus(bad, undefined, U)).not.toThrow();
  });
});

describe("runWrapped", () => {
  const o = realOs();
  test.skipIf(process.platform === "win32")("returns the first line of the user's command and feeds it the stdin", async () => {
    expect(await runWrapped("head -c 5; echo; echo second", "hello world", o)).toBe("hello");
  });
  test.skipIf(process.platform === "win32")("the user's command sees their whole environment", async () => {
    expect(await runWrapped('echo "$MY_STATUS_VAR"', "", { ...o, env: { ...o.env, MY_STATUS_VAR: "visible" } })).toBe("visible");
  });
  test.skipIf(process.platform === "win32")("a failing command gives nothing", async () => expect(await runWrapped("echo hi; exit 3", "", o)).toBe(""));
  test.skipIf(process.platform === "win32")("a slow command is cut off at the limit", async () => {
    const t0 = Date.now();
    expect(await runWrapped("sleep 5; echo late", "", o, 150)).toBe("");
    expect(Date.now() - t0).toBeLessThan(1500);
  });
});

describe("statusline command", () => {
  const mk = () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "sl-"));
    return { d, os: { ...realOs(), env: { ...process.env, LOADOUT_HOME: d, LANG: "C.UTF-8", LC_ALL: "C.UTF-8", WT_SESSION: "1" } } };
  };
  test("reads the session file of the given session; unknown session is idle", async () => {
    const t = mk();
    try {
      expect(await statusline([], JSON.stringify({ session_id: "sess-AAAA1111", ...USAGE }), t.os)).toBe("lo idle │ $0.00 this month │ ctx 41% · 5h 23%");
      const s = await loadSession(t.d, "sess-AAAA1111", "/p", process.pid);
      s.last_plan = plan();
      s.active.skills = ["o/x"];
      await saveSession(t.d, s);
      expect(await statusline([], JSON.stringify({ session_id: "sess-AAAA1111" }), t.os)).toBe("lo small │ x │ $0.00 this month");
    } finally {
      fs.rmSync(t.d, { recursive: true, force: true });
    }
  });
  test("bad stdin, bad session id and a wrap that fails all still print a line", async () => {
    const t = mk();
    try {
      expect(await statusline([], "not json", t.os)).toBe("lo idle │ $0.00 this month");
      expect(await statusline([], JSON.stringify({ session_id: "../evil" }), t.os)).toBe("lo idle │ $0.00 this month");
      if (process.platform !== "win32") {
        expect(await statusline(["--wrap", "exit 1"], "{}", t.os)).toBe("lo idle │ $0.00 this month");
        expect(await statusline(["--wrap", "echo mine"], "{}", t.os)).toBe("mine lo idle │ $0.00 this month");
      }
    } finally {
      fs.rmSync(t.d, { recursive: true, force: true });
    }
  });
});

test("needs repair shows ahead of the names", () => {
  expect(renderStatus({}, base({ active: { skills: ["a/b"] } }), { ...U, broken: true })).toBe("lo idle │ needs repair │ b");
});
