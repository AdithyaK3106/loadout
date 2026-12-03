import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { ai, clean, sandbox } from "../../helpers/ai";

afterEach(clean);

const tree = (d: string): string[] => fs.readdirSync(d, { recursive: true }).map(String).sort();

test("no verb or an unknown verb: one error object, exit 2", async () => {
  const s = sandbox();
  for (const argv of [[], ["bogus"]]) {
    const r = await ai(argv, s.os);
    expect(r.code).toBe(2);
    expect(r.ok).toBe(false);
    expect(r.error.code).toBe("unknown_verb");
    expect(r.error.hint).toContain("catalog");
  }
});

test("an unknown flag is bad usage", async () => {
  const r = await ai(["catalog", "--nope"], sandbox().os);
  expect([r.code, r.verb, r.error.code]).toEqual([2, "catalog", "bad_usage"]);
});

test("catalog lists rows in the contract shape and writes nothing", async () => {
  const s = sandbox();
  fs.mkdirSync(path.join(s.claude, "skills", "mine"), { recursive: true });
  fs.writeFileSync(path.join(s.claude, "skills", "mine", "SKILL.md"), "---\nname: mine\ndescription: d\n---\nx\n");
  const before = tree(s.d);
  const r = await ai(["catalog", "--json"], s.os);
  expect([r.code, r.ok, r.verb]).toEqual([0, true, "catalog"]);
  expect(tree(s.d)).toEqual(before);
  for (const row of r.data.rows) {
    expect(Object.keys(row).sort()).toEqual(["key", "kind", "name", "on", "one_line", "source", "warn"]);
    expect(["skill", "subagent", "mcp", "mode", "technique", "plugin"]).toContain(row.kind);
    expect(["vetted", "yours", "installed-plugin"]).toContain(row.source);
  }
  expect(r.data.rows.find((x: any) => x.key === "skill:user:mine")).toMatchObject({ kind: "skill", source: "yours", on: false });
  const cat = r.data.rows.find((x: any) => x.key === "caveman");
  expect(cat).toMatchObject({ source: "vetted" });
  expect(cat.one_line.length).toBeGreaterThan(5);
});

test("models names the scout and worker choices for the host", async () => {
  const s = sandbox();
  const r = await ai(["models"], s.os);
  expect(r.data.host).toBe("claude");
  expect(r.data.scout).toEqual({ current: "haiku", default: "haiku", choices: ["haiku", "sonnet", "opus"] });
  expect(r.data.worker).toEqual({ current: "per-phase", default: "session", choices: ["session", "haiku", "sonnet", "opus"] });
  const agy = await ai(["models", "--host", "antigravity"], s.os);
  expect(agy.data.scout.choices).toEqual(["gemini-4-hydrogen-low"]);
});

test("status reports what is on, the start check and needs_user, and writes nothing", async () => {
  const s = sandbox();
  const before = tree(s.d);
  const r = await ai(["status"], s.os);
  expect(r.code).toBe(0);
  expect(tree(s.d)).toEqual(before);
  expect(r.data.start_check.state).toBe("broken");
  expect(r.data.start_check.problems.map((p: any) => p.check)).toContain("install manifest");
  expect(Array.isArray(r.data.on)).toBe(true);
  expect(r.data.needs_user.map((n: any) => n.id)).toContain("install");
  expect(r.data.spend).toEqual({ month_usd: 0, scout_usd: 0, workers_usd_estimated: 0, cap: 10, paused: false, ignored_this_month: false });
});

test("status reports the current settings, so a second setup can offer them as defaults", async () => {
  const s = sandbox();
  await ai(["set", "stack", "go"], s.os);
  await ai(["set", "big_jobs", "always"], s.os);
  expect((await ai(["status"], s.os)).data.settings).toEqual({ stack: "go", scout_model: "haiku", worker_model: "per-phase", big_jobs: "always", spend_cap: 10, companions: [] });
});
