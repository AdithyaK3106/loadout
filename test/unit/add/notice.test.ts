import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterInstall } from "../../../src/cli/registry";
import { markSeen, newNotice } from "../../../src/core/add/seen";
import { sessionStartOut } from "../../../src/core/hooks/session";
import { realOs } from "../../../src/platform/paths";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

function world() {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "note-")));
  dirs.push(d);
  const home = path.join(d, "home"), claude = path.join(d, "claude");
  const skill = (name: string) => {
    fs.mkdirSync(path.join(claude, "skills", name), { recursive: true });
    fs.writeFileSync(path.join(claude, "skills", name, "SKILL.md"), `---\nname: ${name}\n---\n`);
  };
  const o = { ...realOs(), env: { ...process.env, LOADOUT_HOME: home, CLAUDE_CONFIG_DIR: claude, CLAUDE_PROJECT_DIR: d }, cwd: d };
  return { home, claude, o, skill };
}

test("nothing before loadout add has run; then one notice for something new, never twice", async () => {
  const w = world();
  w.skill("old");
  expect(await newNotice(w.o)).toBeUndefined();
  await markSeen(w.home, ["skill:user:old"]);
  expect(await newNotice(w.o)).toBeUndefined();
  w.skill("fresh");
  w.skill("fresher");
  expect(await newNotice(w.o)).toContain('2 new plugins or skills. Run "loadout add" in a terminal.');
  expect(await newNotice(w.o)).toBeUndefined();
});

test("session start carries the bootstrap line and the notice; a broken config gives no notice and no error", async () => {
  const w = world();
  await markSeen(w.home, []);
  w.skill("fresh");
  const out = JSON.parse(await sessionStartOut(JSON.stringify({ source: "startup", session_id: "abc12345" }), w.o)).hookSpecificOutput.additionalContext as string;
  expect(out).toContain("Add-ons are managed by loadout");
  expect(out).toContain("1 new plugin or skill");
  fs.writeFileSync(path.join(w.claude, "settings.json"), "{ nope");
  fs.writeFileSync(path.join(w.home, "state", "seen.json"), "{ nope");
  fs.rmSync(path.join(w.home, "state", "seen.json.bak"), { force: true });
  expect(await newNotice(w.o)).toBeUndefined();
});

test("install opens the picker unless --no-add or --dry-run", async () => {
  let opened = 0;
  const add = async () => (opened++, 0);
  await afterInstall(["--no-add"], realOs(), add);
  await afterInstall(["--dry-run"], realOs(), add);
  expect(opened).toBe(0);
  await afterInstall([], realOs(), add);
  expect(opened).toBe(1);
});
