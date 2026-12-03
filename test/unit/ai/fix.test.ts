import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { readHistory } from "../../../src/core/add/history";
import { snoozed } from "../../../src/core/ai/fix";
import { install, type Run } from "../../../src/core/install/install";
import { ai, clean, sandbox } from "../../helpers/ai";
import { fakeClaude } from "../../helpers/fake-claude";

afterEach(clean);

async function installed() {
  const s = sandbox();
  const c = fakeClaude();
  await install({ os: s.os, run: c.run });
  const scout = path.join(s.claude, "agents", "loadout-scout.md");
  const deps = { run: c.run as Run };
  return { ...s, scout, deps, run: c.run };
}

test("a healthy install has no steps", async () => {
  const s = await installed();
  const r = await ai(["fix"], s.os, s.deps);
  expect(r.data.plan.steps.filter((x: any) => x.id === "install")).toEqual([]);
});

test("fix plans, needs the token, applies, and undo puts the broken state back", async () => {
  const s = await installed();
  fs.rmSync(s.scout);
  const plan = await ai(["fix"], s.os, s.deps);
  expect(plan.data.changed).toBe(false);
  const step = plan.data.plan.steps.find((x: any) => x.id === "install");
  expect(step).toMatchObject({ undoable: true });
  expect(step.check).toContain("scout agent");
  expect(step.says.length).toBeGreaterThan(10);
  expect(fs.existsSync(s.scout)).toBe(false);
  expect((await ai(["status"], s.os, s.deps)).data.needs_user.map((n: any) => n.id)).toContain("install");

  expect((await ai(["fix", "--yes"], s.os, s.deps)).error.code).toBe("needs_input");
  expect((await ai(["fix", "--yes", "--plan-token", "nope"], s.os, s.deps)).error.code).toBe("bad_token");

  const again = await ai(["fix"], s.os, s.deps);
  const done = await ai(["fix", "--yes", "--only", "install", "--plan-token", again.data.plan_token], s.os, s.deps);
  expect(done.data.changed).toBe(true);
  expect(done.data.applied).toContain("install");
  expect(fs.existsSync(s.scout)).toBe(true);
  expect((await readHistory(s.home)).length).toBe(1);

  await ai(["undo"], s.os, s.deps);
  expect(fs.existsSync(s.scout)).toBe(false);
});

test("a token is void when the broken state changed", async () => {
  const s = await installed();
  fs.rmSync(s.scout);
  const plan = await ai(["fix"], s.os, s.deps);
  fs.rmSync(path.join(s.claude, "agents", "lo-phase-code.md"));
  const r = await ai(["fix", "--yes", "--plan-token", plan.data.plan_token], s.os, s.deps);
  expect(r.error.code).toBe("plan_stale");
  expect(fs.existsSync(s.scout)).toBe(false);
});

test("--only runs the chosen step and rejects an unplanned one", async () => {
  const s = await installed();
  fs.rmSync(s.scout);
  const plan = await ai(["fix"], s.os, s.deps);
  const bad = await ai(["fix", "--yes", "--only", "chmod", "--plan-token", plan.data.plan_token], s.os, s.deps);
  expect(bad.error.code).toBe("unknown_id");
});

test("--snooze records a no for seven days; status still lists it", async () => {
  const s = await installed();
  fs.rmSync(s.scout);
  const r = await ai(["fix", "--snooze", "install"], s.os, s.deps);
  expect(r.data).toMatchObject({ changed: true, snoozed: "install" });
  expect([...(await snoozed(s.home))]).toEqual(["install"]);
  expect([...(await snoozed(s.home, Date.now() + 7 * 86_400_000 + 1000))]).toEqual([]);
  expect((await ai(["status"], s.os, s.deps)).data.needs_user.map((n: any) => n.id)).toContain("install");
  expect((await ai(["fix", "--snooze", "bogus"], s.os, s.deps)).error.code).toBe("unknown_id");
  expect((await ai(["fix", "--snooze", "install"], s.os, s.deps)).data.changed).toBe(false);
});

test.skipIf(process.platform === "win32")("a settings.json that cannot be read stops the repair, and undo never deletes it", async () => {
  const s = await installed();
  fs.rmSync(s.scout);
  const settings = path.join(s.claude, "settings.json");
  const plan = await ai(["fix"], s.os, s.deps);
  const text = fs.readFileSync(settings, "utf8");
  fs.chmodSync(settings, 0o000);
  try {
    const r = await ai(["fix", "--yes", "--only", "install", "--plan-token", plan.data.plan_token], s.os, s.deps);
    expect(r.ok).toBe(false);
  } finally {
    fs.chmodSync(settings, 0o600);
  }
  expect(fs.readFileSync(settings, "utf8")).toBe(text);
});

test("a repair that fails after writing can still be undone, and the MCP entry comes back", async () => {
  const s = await installed();
  fs.rmSync(s.scout);
  const failing: Run = async (args) => (args[1] === "add-json" ? { code: 1, stdout: "", stderr: "boom" } : s.run(args));
  const plan = await ai(["fix"], s.os, { run: failing });
  const r = await ai(["fix", "--yes", "--only", "install", "--plan-token", plan.data.plan_token], s.os, { run: failing });
  expect(r.error.hint).toContain("loadout ai undo");
  expect((await s.run(["mcp", "get", "loadout"])).code).toBe(1);
  await ai(["undo"], s.os, s.deps);
  expect((await s.run(["mcp", "get", "loadout"])).code).toBe(0);
  expect(fs.existsSync(s.scout)).toBe(false);
});
