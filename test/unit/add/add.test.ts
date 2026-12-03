import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { listChoices } from "../../../src/core/add/choices";
import { readControls } from "../../../src/core/controls";
import { ai } from "../../helpers/ai";
import { realOs } from "../../../src/platform/paths";

const dirs: string[] = [];
let lines: string[];
let spies: ReturnType<typeof spyOn>[];
beforeEach(() => {
  lines = [];
  spies = [process.stdout, process.stderr].map((s) => spyOn(s, "write").mockImplementation(((x: string) => (lines.push(String(x)), true)) as never));
});
afterEach(() => {
  for (const s of spies) s.mockRestore();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
const said = () => lines.join("");

function world() {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "add-")));
  dirs.push(d);
  const home = path.join(d, "home"), claude = path.join(d, "claude"), project = path.join(d, "proj");
  const skill = (root: string, name: string) => {
    fs.mkdirSync(path.join(root, name), { recursive: true });
    fs.writeFileSync(path.join(root, name, "SKILL.md"), `---\nname: ${name}\ndescription: The ${name} skill\n---\nbody\n`);
  };
  const plugin = (name: string, skills: string[], extras: string[] = []) => {
    const at = path.join(claude, "plugins", "cache", "m", name);
    for (const s of skills) skill(path.join(at, "skills"), s);
    for (const x of extras) fs.mkdirSync(path.join(at, x), { recursive: true });
    return at;
  };
  const pure = plugin("pure", ["one", "two"]);
  const heavy = plugin("heavy", ["three"], ["hooks"]);
  fs.writeFileSync(path.join(claude, "plugins", "installed_plugins.json"), JSON.stringify({ plugins: { "pure@m": [{ scope: "user", installPath: pure }], "heavy@m": [{ scope: "user", installPath: heavy }] } }));
  fs.writeFileSync(path.join(claude, "settings.json"), JSON.stringify({ enabledPlugins: { "pure@m": true, "heavy@m": true } }));
  skill(path.join(claude, "skills"), "notes");
  skill(path.join(project, ".claude", "skills"), "style");
  fs.mkdirSync(path.join(home, "registry"), { recursive: true });
  fs.cpSync("registry/items", path.join(home, "registry", "items"), { recursive: true });
  fs.cpSync("test/fixtures/library", path.join(home, "library"), { recursive: true });
  // A dead download server: nothing in these tests may need the network.
  const o = { ...realOs(), env: { ...process.env, LOADOUT_HOME: home, CLAUDE_CONFIG_DIR: claude, CLAUDE_PROJECT_DIR: project, LOADOUT_TARBALL_BASE: "http://127.0.0.1:1", LOADOUT_GEMINI_DIR: path.join(d, "no-agy") }, cwd: project };
  const settings = () => JSON.parse(fs.readFileSync(path.join(claude, "settings.json"), "utf8"));
  return { d, home, claude, project, o, settings };
}

const by = (rows: { label: string }[], label: string) => rows.find((r) => r.label === label) as any;

test("choices show every source with safe ticks and name what would be lost", async () => {
  const w = world();
  const rows = await listChoices(w.o);
  expect([...new Set(rows.map((r) => r.group))]).toEqual(["Your plugins", "Your skills", "Loadout catalog"]);
  expect(by(rows, "pure")).toMatchObject({ on: true, was: false, note: "2 skills" });
  expect(by(rows, "heavy")).toMatchObject({ on: false, warn: "loses: hooks" });
  expect(by(rows, "notes")).toMatchObject({ on: true, note: "user" });
  expect(by(rows, "style")).toMatchObject({ on: true, note: "this project" });
  expect(by(rows, "obra/superpowers/test-driven-development").on).toBe(true);
  expect(by(rows, "oraios/serena").on).toBe(false);
  expect(by(rows, "oraios/serena").warn).toContain("runs a server");
  expect(by(rows, "ponytail").on).toBe(false);
});

test("a switched-off plugin and skill are listed as off, can be adopted by key, and stay off when undone", async () => {
  const w = world();
  fs.writeFileSync(path.join(w.claude, "settings.json"), JSON.stringify({ enabledPlugins: { "pure@m": false, "heavy@m": false }, skillOverrides: { notes: "off" } }));
  const rows = await listChoices(w.o);
  expect(by(rows, "pure")).toMatchObject({ on: false, was: false, note: "2 skills, off" });
  expect(by(rows, "heavy").warn).toBeUndefined(); // already off: adopting it loses nothing
  expect(by(rows, "notes")).toMatchObject({ on: false, note: "user, off" });
  const keys = ["pure", "heavy", "notes"].map((n) => by(rows, n).key);
  expect((await ai(["add", "--on", ...keys, "--yes"], w.o)).ok).toBe(true);
  expect(w.settings().enabledPlugins).toEqual({ "pure@m": false, "heavy@m": false });
  expect(by(await listChoices(w.o), "pure")).toMatchObject({ on: true, was: true });
  await ai(["undo"], w.o);
  expect(w.settings().enabledPlugins["pure@m"]).toBe(false);
  expect(w.settings().skillOverrides).toEqual({ notes: "off" });
});
