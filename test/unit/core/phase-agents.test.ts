import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { doctor } from "../../../src/core/install/doctor";
import { type Run, install, uninstall } from "../../../src/core/install/install";
import { PHASE_AGENT_KINDS, phaseAgentName } from "../../../src/core/runs/policies";
import { realOs } from "../../../src/platform/paths";

const MCP = "mcp__loadout__loadout_phase_result, mcp__loadout__loadout_card, mcp__loadout__loadout_find, mcp__loadout__loadout_describe, mcp__loadout__loadout_call";
const WRITING = `Read, Write, Edit, Bash, Glob, Grep, ${MCP}`;
const READONLY = `Read, Grep, Glob, Bash, ${MCP}`;
const front = (kind: string) => {
  const t = fs.readFileSync(`assets/agents/${phaseAgentName(kind)}.md`, "utf8");
  const m = /^---\n([\s\S]*?)\n---\n/.exec(t)!;
  return { fm: Object.fromEntries(m[1]!.split("\n").map((l) => [l.slice(0, l.indexOf(":")), l.slice(l.indexOf(":") + 1).trim()])), body: t.slice(m[0].length) };
};

test("names", () => {
  expect([...PHASE_AGENT_KINDS]).toEqual(["task", "architecture", "code", "tests", "bughunt", "fix", "report", "research", "mechanical"]);
  expect(phaseAgentName("fix")).toBe("lo-phase-fix");
});

for (const kind of PHASE_AGENT_KINDS) {
  test(`asset lo-phase-${kind}`, () => {
    const { fm, body } = front(kind);
    expect(fm.name).toBe(`lo-phase-${kind}`);
    expect(fm.description).toContain("loadout");
    expect("model" in fm).toBe(false);
    expect(fm.tools).toBe(kind === "bughunt" || kind === "research" ? READONLY : WRITING);
    expect(fm.tools).not.toContain("Skill");
    expect(body.trim().split("\n").length).toBeLessThanOrEqual(6);
  });
}

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const run: Run = async (a) => ({ code: a[0] === "--version" || (a[0] === "mcp" && a[1] !== "get") ? 0 : 1, stdout: a[0] === "--version" ? "2.1.323 (Claude Code)\n" : "", stderr: "" });
const sandbox = () => {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pa-")));
  dirs.push(d);
  fs.mkdirSync(path.join(d, "claude"));
  return { claude: path.join(d, "claude"), os: { ...realOs(), env: { ...process.env, LOADOUT_HOME: path.join(d, "home"), CLAUDE_CONFIG_DIR: path.join(d, "claude") }, cwd: d } };
};

test("install writes all 10 agents, uninstall removes them, doctor checks each and flags a missing one", async () => {
  const t = sandbox();
  const names = ["loadout-scout", ...PHASE_AGENT_KINDS.map(phaseAgentName)];
  await install({ os: t.os, run });
  for (const n of names) expect(fs.existsSync(path.join(t.claude, "agents", `${n}.md`))).toBe(true);
  expect(names).toHaveLength(10);
  const checks = await doctor({ os: t.os, run });
  for (const n of names.slice(1)) expect(checks.find((x) => x.name === `agent ${n}`)).toMatchObject({ status: "ok" });
  fs.rmSync(path.join(t.claude, "agents", "lo-phase-fix.md"));
  const c = (await doctor({ os: t.os, run })).find((x) => x.name === "agent lo-phase-fix");
  expect(c).toMatchObject({ status: "fail" });
  expect(JSON.stringify(c)).toContain("run: loadout install");
  await install({ os: t.os, run });
  await uninstall({ os: t.os, run });
  for (const n of names) expect(fs.existsSync(path.join(t.claude, "agents", `${n}.md`))).toBe(false);
});
