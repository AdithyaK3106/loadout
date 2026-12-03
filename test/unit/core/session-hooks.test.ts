import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BOOTSTRAP, gc, sessionEnd, sessionStart } from "../../../src/core/hooks/session";
import { activateSkills } from "../../../src/core/activators/skills";
import { loadSession, saveSession } from "../../../src/core/state/session";
import { realOs } from "../../../src/platform/paths";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
function env() {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "sh-")));
  dirs.push(d);
  const home = path.join(d, "home");
  const claude = path.join(d, "claude");
  fs.cpSync("test/fixtures/library", path.join(home, "library"), { recursive: true });
  return { d, home, claude, os: { ...realOs(), env: { ...process.env, LOADOUT_HOME: home, CLAUDE_CONFIG_DIR: claude } } };
}
const SKILL = "obra/superpowers/test-driven-development";
const DEAD = 2_000_000_000;

describe("session-start", () => {
  test("bootstrap on startup and clear only, at most 300 characters", () => {
    expect(BOOTSTRAP.length).toBeLessThanOrEqual(300);
    for (const source of ["startup", "clear"]) expect(JSON.parse(sessionStart(JSON.stringify({ source }))).hookSpecificOutput).toEqual({ hookEventName: "SessionStart", additionalContext: BOOTSTRAP });
    for (const source of ["resume", "compact", undefined]) expect(sessionStart(JSON.stringify({ source }))).toBe("{}");
  });
  test("bad input still gives valid JSON", () => {
    for (const bad of ["", "not json", "null", "[]", "5"]) expect(JSON.parse(sessionStart(bad))).toEqual({});
  });
});

describe("session-end", () => {
  test("releases the links of a session whose gateway is dead, leaves a live one alone", async () => {
    const t = env();
    await activateSkills([SKILL], { home: t.home, claude: t.claude, sessionId: "sess-AAAA1111", pid: DEAD });
    for (const [sid, pid] of [["sess-AAAA1111", DEAD], ["sess-BBBB2222", process.pid]] as const) {
      const s = await loadSession(t.home, sid, "/p", pid);
      await saveSession(t.home, s);
    }
    await activateSkills([SKILL], { home: t.home, claude: t.claude, sessionId: "sess-BBBB2222", pid: process.pid });
    expect(await sessionEnd(JSON.stringify({ session_id: "sess-BBBB2222" }), t.os)).toBe("{}");
    expect(fs.readdirSync(path.join(t.claude, "skills"))).toHaveLength(1);
    await sessionEnd(JSON.stringify({ session_id: "sess-AAAA1111" }), t.os);
    const left = JSON.parse(fs.readFileSync(path.join(t.home, "state", "links.json"), "utf8")).links;
    expect(Object.values(left).flatMap((e: any) => e.refs.map((r: any) => r.session_id))).toEqual(["sess-BBBB2222"]);
  });
  test("bad input and a session that never existed are fine", async () => {
    const t = env();
    for (const bad of ["", "x", JSON.stringify({ session_id: "../evil" }), JSON.stringify({ session_id: "sess-NOPE0000" })]) expect(await sessionEnd(bad, t.os)).toBe("{}");
  });
});

describe("gc", () => {
  test("dry run lists, a real run releases dead links and old dead sessions", async () => {
    const t = env();
    await activateSkills([SKILL], { home: t.home, claude: t.claude, sessionId: "sess-AAAA1111", pid: DEAD });
    const old = await loadSession(t.home, "sess-OLDD0000", "/p", DEAD);
    await saveSession(t.home, old);
    await saveSession(t.home, old); // a second save makes the .bak
    const f = path.join(t.home, "state", "sessions", "sess-OLDD0000.json");
    const past = new Date(Date.now() - 10 * 86_400_000);
    fs.utimesSync(f, past, past);
    const mine = await loadSession(t.home, "sess-LIVE0000", "/p", process.pid);
    await saveSession(t.home, mine);
    fs.utimesSync(path.join(t.home, "state", "sessions", "sess-LIVE0000.json"), past, past);
    const dry = await gc({ os: t.os, dryRun: true });
    expect(dry.join("\n")).toContain("would release link");
    expect(dry.join("\n")).toContain("would remove session sess-OLDD0000");
    expect(fs.readdirSync(path.join(t.claude, "skills"))).toHaveLength(1);
    expect(fs.existsSync(f)).toBe(true);
    const real = await gc({ os: t.os });
    expect(real.length).toBe(dry.length);
    expect(fs.readdirSync(path.join(t.claude, "skills"))).toEqual([]);
    expect(fs.existsSync(f)).toBe(false);
    expect(fs.existsSync(`${f}.bak`)).toBe(false);
    expect(fs.existsSync(path.join(t.home, "state", "sessions", "sess-LIVE0000.json"))).toBe(true);
    expect(await gc({ os: t.os })).toEqual([]);
  });
  test("nothing there is fine", async () => expect(await gc({ os: env().os })).toEqual([]));
});

import { resumeSummary, runLine } from "../../../src/core/hooks/session";

describe("slice 13: run summary after resume or compact", () => {
  const run = (status: string, phases: [string, string][]) => ({ run_id: "r7f3k", status, updated_at: new Date().toISOString(), phases: phases.map(([key, st]) => ({ key, status: st })) }) as any;
  test("one line per state, none for finished runs", () => {
    expect(runLine(run("running", [["p1", "done"], ["p2", "running"], ["p3", "pending"]]))).toBe("[loadout] Run r7f3k in progress: p1 ✔, p2 running, p3 pending. Continue with mcp__loadout__loadout_next.");
    expect(runLine(run("awaiting_checkpoint", [["p1", "done"]]))).toContain("loadout_checkpoint");
    expect(runLine(run("paused", [["p1", "pending"]]))).toContain("loadout_resume");
    expect(runLine(run("completed", [["p1", "done"]]))).toBeUndefined();
  });
  test("an abandoned run is not advertised", () => {
    const r = { ...run("running", [["p1", "pending"]]), updated_at: new Date(Date.now() - 31 * 60_000).toISOString() };
    expect(runLine(r)).toBeUndefined();
    expect(runLine({ ...r, updated_at: new Date().toISOString() })).toContain("in progress");
  });
  test("resumeSummary is {} for startup, bad input and sessions without a run", async () => {
    expect(await resumeSummary(JSON.stringify({ source: "startup", session_id: "sess-AAAA1111" }))).toBe("{}");
    expect(await resumeSummary("garbage")).toBe("{}");
    expect(await resumeSummary(JSON.stringify({ source: "resume", session_id: "../x" }))).toBe("{}");
  });
});
