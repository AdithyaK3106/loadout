import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { sessionStartOut } from "../../../src/core/hooks/session";
import { install } from "../../../src/core/install/install";
import { startLine } from "../../../src/core/start-check";
import { statusline } from "../../../src/core/statusline";
import { refreshUpdate, updateNotice } from "../../../src/core/update-notice";
import { ai, clean, sandbox } from "../../helpers/ai";
import { fakeClaude } from "../../helpers/fake-claude";

afterEach(clean);

async function installed() {
  const s = sandbox();
  const c = fakeClaude();
  await install({ os: s.os, run: c.run });
  const agent = (n: string) => path.join(s.claude, "agents", `${n}.md`);
  return { ...s, run: c.run, agent };
}

test("a healthy install is silent", async () => {
  expect(await startLine((await installed()).os)).toBeUndefined();
});

test("one line, at most three problems, no paths", async () => {
  const s = await installed();
  fs.rmSync(s.agent("loadout-scout"));
  fs.rmSync(s.agent("lo-phase-code"));
  fs.rmSync(s.agent("lo-phase-fix"));
  fs.writeFileSync(path.join(s.claude, "settings.json"), "{}");
  const line = (await startLine(s.os))!;
  expect(line).toStartWith("[loadout] Broken: ");
  expect(line).toEndWith("Ask the user in plain words whether to repair, then run: loadout ai fix. Ask once this session.");
  expect(line).not.toContain("\n");
  expect(line).not.toContain(s.d);
  expect(line.slice("[loadout] Broken: ".length, line.indexOf(". Ask")).split(", ")).toEqual(["hooks missing", "scout agent missing", "phase agent missing"].filter(Boolean));
});

test("a no snoozes that step's line; status still lists it", async () => {
  const s = await installed();
  fs.rmSync(s.agent("loadout-scout"));
  await ai(["fix", "--snooze", "install"], s.os, { run: s.run });
  expect(await startLine(s.os)).toBeUndefined();
  expect((await ai(["status"], s.os, { run: s.run })).data.needs_user.map((n: any) => n.id)).toContain("install");
});

test("past the deadline it says nothing and records unchecked", async () => {
  const s = await installed();
  fs.rmSync(s.agent("loadout-scout"));
  expect(await startLine(s.os, { deadlineMs: 5, checks: () => new Promise(() => {}) })).toBeUndefined();
  expect(JSON.parse(fs.readFileSync(path.join(s.home, "state", "start-check.json"), "utf8")).state).toBe("unchecked");
});

test("the update notice is dropped while a repair line shows, then said once per version", async () => {
  const s = await installed();
  await refreshUpdate(s.os, { check: async () => "v9.0.0" });
  const scout = fs.readFileSync(s.agent("loadout-scout"));
  fs.rmSync(s.agent("loadout-scout"));
  const start = () => sessionStartOut(JSON.stringify({ source: "startup" }), s.os, "v0.2.0");
  const broken = await start();
  expect(broken).toContain("Broken: scout agent missing");
  expect(broken).not.toContain("v9.0.0");
  fs.writeFileSync(s.agent("loadout-scout"), scout);
  const next = await start();
  expect(next).toContain("v9.0.0");
  expect(next).toContain("loadout ai update");
  expect(await updateNotice(s.os, "v0.2.0")).toBeUndefined();
  await refreshUpdate(s.os, { check: async () => "v9.1.0", now: Date.now() + 86_400_000 });
  expect(await start()).toContain("v9.1.0");
});

test("the notice can be switched off through loadout ai", async () => {
  const s = await installed();
  await refreshUpdate(s.os, { check: async () => "v9.0.0" });
  await ai(["set", "update_notice", "no"], s.os, { run: s.run });
  expect(await updateNotice(s.os, "v0.2.0")).toBeUndefined();
});

test("the status line says needs repair when the hooks are gone, and not otherwise", async () => {
  const s = await installed();
  expect(await statusline([], "{}", s.os)).not.toContain("needs repair");
  fs.writeFileSync(path.join(s.claude, "settings.json"), "{}");
  expect(await statusline([], "{}", s.os)).toContain("needs repair");
});
