import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { addCmd } from "../../../src/cli/add";
import { listChoices } from "../../../src/core/add/choices";
import { readControls } from "../../../src/core/controls";
import { loadSettings } from "../../../src/core/settings";
import type { Tty } from "../../../src/core/add/picker";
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
  const o = { ...realOs(), env: { ...process.env, LOADOUT_HOME: home, CLAUDE_CONFIG_DIR: claude, CLAUDE_PROJECT_DIR: project, LOADOUT_TARBALL_BASE: "http://127.0.0.1:1" }, cwd: project };
  const settings = () => JSON.parse(fs.readFileSync(path.join(claude, "settings.json"), "utf8"));
  return { d, home, claude, project, o, settings };
}

const tty = (chunks: string[]): Tty & { out: string[]; closed: number } => {
  const t = { out: [] as string[], closed: 0, next: async () => chunks.shift(), write: (s: string) => void t.out.push(s), size: () => ({ rows: 80, cols: 100 }), close: () => void t.closed++ };
  return t;
};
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

test("--list prints JSON and writes nothing", async () => {
  const w = world();
  const before = fs.readFileSync(path.join(w.claude, "settings.json"), "utf8");
  expect(await addCmd(["--list"], w.o)).toBe(0);
  expect(JSON.parse(said()).some((r: any) => r.label === "heavy")).toBe(true);
  expect(fs.readFileSync(path.join(w.claude, "settings.json"), "utf8")).toBe(before);
  expect(fs.existsSync(path.join(w.home, "state"))).toBe(false);
});

test("no terminal changes nothing and says what to run", async () => {
  const w = world();
  expect(await addCmd([], w.o, () => undefined)).toBe(0);
  expect(said()).toContain("loadout add");
  expect(w.settings().enabledPlugins["pure@m"]).toBe(true);
});

test("quit, or answering anything but y, changes nothing and the terminal is closed", async () => {
  for (const keys of [["q"], ["\r", "n"]]) {
    const w = world();
    const t = tty([...keys]);
    expect(await addCmd([], w.o, () => t)).toBe(0);
    expect(w.settings()).toEqual({ enabledPlugins: { "pure@m": true, "heavy@m": true } });
    expect((await readControls(w.home)).catalogOff).toBeUndefined();
    expect(t.closed).toBeGreaterThan(0);
  }
});

test("enter then y adopts the ticked ones, saves the catalog, switches routing to auto, and unticking undoes", async () => {
  const w = world();
  expect(await addCmd([], w.o, () => tty(["\r", "y"]))).toBe(0);
  expect(w.settings().enabledPlugins).toEqual({ "pure@m": false, "heavy@m": true });
  expect(w.settings().skillOverrides).toEqual({ notes: "off" });
  expect(JSON.parse(fs.readFileSync(path.join(w.project, ".claude", "settings.local.json"), "utf8")).skillOverrides).toEqual({ style: "off" });
  const off = (await readControls(w.home)).catalogOff!;
  expect(off).not.toContain("obra/superpowers/test-driven-development");
  expect(off).toContain("oraios/serena");
  expect((await loadSettings(w.home)).settings.routing.default).toBe("auto");
  expect(said()).toContain("loadout config set routing.default raw");
  expect(fs.readdirSync(path.join(w.home, "backups")).length).toBe(1);
  const rows = await listChoices(w.o);
  expect(by(rows, "pure")).toMatchObject({ on: true, was: true });
  expect(by(rows, "notes")).toMatchObject({ on: true, was: true });
  // untick the first row (pure) and apply
  const first = rows.findIndex((r) => r.label === "pure");
  expect(await addCmd([], w.o, () => tty([...Array(first).fill("j"), " ", "\r", "y"]))).toBe(0);
  expect(w.settings().enabledPlugins["pure@m"]).toBe(true);
  expect(w.settings().skillOverrides).toEqual({ notes: "off" });
});

test("a partly ticked plugin copies only those skills and says the rest become unavailable", async () => {
  const w = world();
  const rows = await listChoices(w.o);
  const at = rows.findIndex((r) => r.label === "pure");
  const t = tty([...Array(at).fill("j"), "\x1b[C", "j", " ", "\r", "y"]);
  expect(await addCmd([], w.o, () => t)).toBe(0);
  expect(t.out.join("") + said()).toContain("unavailable");
  expect(by(await listChoices(w.o), "pure").children.map((c: any) => [c.label, c.on])).toEqual([["one", false], ["two", true]]);
});

test("a routing choice the user made is left alone", async () => {
  const w = world();
  fs.writeFileSync(path.join(w.home, "config.yaml"), "routing:\n  default: raw\n");
  expect(await addCmd(["pure", "--yes"], w.o)).toBe(0);
  expect((await loadSettings(w.home)).settings.routing.default).toBe("raw");
});

test("named adopt needs --force when something is lost, and one failure does not stop the rest", async () => {
  const w = world();
  expect(await addCmd(["heavy", "--yes"], w.o)).toBe(1);
  expect(w.settings().enabledPlugins["heavy@m"]).toBe(true);
  expect(said()).toContain("--force");
  fs.writeFileSync(path.join(w.project, ".claude", "settings.local.json"), "{ broken");
  expect(await addCmd(["style", "notes", "--yes"], w.o)).toBe(1);
  expect(w.settings().skillOverrides).toEqual({ notes: "off" });
  expect(await addCmd(["heavy", "--yes", "--force"], w.o)).toBe(0);
  expect(w.settings().enabledPlugins["heavy@m"]).toBe(false);
  expect(await addCmd(["nope", "--yes"], w.o)).toBe(1);
});

// The point of the picker: a plugin or skill already switched off is still offered, so no /plugin round trip is needed.
test("switched-off plugins and skills are listed unticked as off, can be adopted, and stay off when undone", async () => {
  const w = world();
  fs.writeFileSync(path.join(w.claude, "settings.json"), JSON.stringify({ enabledPlugins: { "pure@m": false, "heavy@m": false }, skillOverrides: { notes: "off" } }));
  const rows = await listChoices(w.o);
  expect(by(rows, "pure")).toMatchObject({ on: false, was: false, note: "2 skills, off" });
  expect(by(rows, "heavy")).toMatchObject({ on: false, note: "1 skill, off" });
  expect(by(rows, "heavy").warn).toBeUndefined(); // already off: adopting it loses nothing
  expect(by(rows, "notes")).toMatchObject({ on: false, note: "user, off" });
  expect(await addCmd(["pure", "heavy", "notes", "--yes"], w.o)).toBe(0);
  expect(w.settings().enabledPlugins).toEqual({ "pure@m": false, "heavy@m": false });
  expect(by(await listChoices(w.o), "pure")).toMatchObject({ on: true, was: true });
  const at = (await listChoices(w.o)).findIndex((r) => r.label === "pure");
  expect(await addCmd([], w.o, () => tty([...Array(at).fill("j"), " ", "\r", "y"]))).toBe(0);
  expect(w.settings().enabledPlugins["pure@m"]).toBe(false);
});
