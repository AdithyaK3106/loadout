import { expect, test } from "bun:test";
import { mkdir, writeFile, copyFile } from "node:fs/promises";
import { join } from "node:path";
import { loadSession, saveSession, sessionFile } from "../../../src/core/state/session";
import { tmpDir } from "../../helpers/tmp";

const mk = async () => {
  const home = tmpDir("lo-sess-");
  await mkdir(join(home, "state", "sessions"), { recursive: true });
  return home;
};

test("sessionFile rejects bad sids with LO-110", () => {
  for (const sid of ["../evil-session", "", "a".repeat(80)])
    expect(() => sessionFile("/h", sid)).toThrow(expect.objectContaining({ code: "LO-110" }));
  expect(sessionFile("/h", "sess-1234")).toBe(join("/h", "state", "sessions", "sess-1234.json"));
});

test("fresh state when absent; round trip keeps fields", async () => {
  const home = await mk();
  const s = await loadSession(home, "sess-1234", "/proj", 42);
  expect(s).toMatchObject({ schema_version: 1, session_id: "sess-1234", gateway_pid: 42, project_dir: "/proj", needs_scout: false, guard_fired: false, active: { skills: [] }, vocab: [], cron_prompts: [], tool_callers: {}, warnings: [] });
  s.needs_scout = true;
  s.pending_request = { id: "rq_X", prompt_hash: "h", created_at: "t", scout_running: true };
  s.current_plan_id = "pl_Y";
  s.active.skills = ["a"];
  s.vocab = ["v"];
  s.cron_prompts = ["c"];
  s.pending_summary = "sum";
  s.warnings = ["w"];
  s.tool_callers.t1 = { agent_type: "x", agent_id: "y", ts: 1 };
  await saveSession(home, s);
  expect(await loadSession(home, "sess-1234", "/other", 1)).toEqual(s);
});

test("saving 600 tool_callers keeps newest 500", async () => {
  const home = await mk();
  const s = await loadSession(home, "sess-1234", "/p", 1);
  for (let i = 0; i < 600; i++) s.tool_callers[`t${i}`] = { ts: i };
  await saveSession(home, s);
  const l = await loadSession(home, "sess-1234", "/p", 1);
  const keys = Object.keys(l.tool_callers);
  expect(keys.length).toBe(500);
  expect(l.tool_callers.t599).toBeDefined();
  expect(l.tool_callers.t100).toBeDefined();
  expect(l.tool_callers.t99).toBeUndefined();
});

test("corrupt main + valid .bak loads .bak", async () => {
  const home = await mk();
  const s = await loadSession(home, "sess-1234", "/p", 1);
  s.vocab = ["kept"];
  await saveSession(home, s);
  const f = sessionFile(home, "sess-1234");
  await copyFile(f, `${f}.bak`);
  await writeFile(f, "{not json");
  expect((await loadSession(home, "sess-1234", "/p", 1)).vocab).toEqual(["kept"]);
});

test("L-3: a state file with the wrong shape is treated as absent", async () => {
  const home = await mk();
  await writeFile(sessionFile(home, "sess-1234"), JSON.stringify({ schema_version: 1, session_id: "sess-1234", vocab: "oops" }));
  expect((await loadSession(home, "sess-1234", "/p", 1)).vocab).toEqual([]);
});

test("L-3: vocab and cron_prompts are capped at 500 on save", async () => {
  const home = await mk();
  const s = await loadSession(home, "sess-1234", "/p", 1);
  s.vocab = Array.from({ length: 700 }, (_, i) => `v${i}`);
  s.cron_prompts = Array.from({ length: 700 }, (_, i) => `c${i}`);
  await saveSession(home, s);
  const r = await loadSession(home, "sess-1234", "/p", 1);
  expect(r.vocab).toHaveLength(500);
  expect(r.vocab[499]).toBe("v699");
  expect(r.cron_prompts).toHaveLength(500);
});

test("A4: file and .bak both corrupt gives a blank state, not a throw", async () => {
  const home = await mk();
  const f = sessionFile(home, "sess-1234");
  await writeFile(f, "{nope");
  await writeFile(`${f}.bak`, "{nope");
  expect(await loadSession(home, "sess-1234", "/proj", 1)).toMatchObject({ session_id: "sess-1234", active: { skills: [] } });
});

test("loadSession: only LO-502 returns blank; other read errors propagate", async () => {
  const home = await mk();
  const f = sessionFile(home, "sess-1234");
  await writeFile(f, "{bad"); await writeFile(`${f}.bak`, "{bad");
  expect((await loadSession(home, "sess-1234", "/p", 1)).session_id).toBe("sess-1234");
  // a directory in place of the file: EISDIR is not corruption
  const h2 = await mk();
  await mkdir(sessionFile(h2, "sess-1234"));
  await expect(loadSession(h2, "sess-1234", "/p", 1)).rejects.not.toMatchObject({ code: "LO-502" });
});
