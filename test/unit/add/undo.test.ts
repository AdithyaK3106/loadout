import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ai } from "../../helpers/ai";
import { listChoices } from "../../../src/core/add/choices";
import { readControls } from "../../../src/core/controls";
import { loadSettings } from "../../../src/core/settings";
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

test("undo reverses the last add, one at a time", async () => {
  const w = world();
  const on = async (n: string) => ai(["add", "--on", by(await listChoices(w.o), n).key, "--yes"], w.o);
  expect((await ai(["undo"], w.o)).data.changed).toBe(false);
  await on("pure");
  await on("notes");
  await ai(["undo"], w.o); // the second one: notes
  expect(by(await listChoices(w.o), "notes").was).toBe(false);
  expect(by(await listChoices(w.o), "pure").was).toBe(true);
  await ai(["undo"], w.o);
  expect(by(await listChoices(w.o), "pure").was).toBe(false);
  expect(w.settings().enabledPlugins["pure@m"]).toBe(true); // back as it was
});

test("undo puts the catalog ticks back", async () => {
  const w = world();
  const rows = await listChoices(w.o);
  const cat = rows.filter((r) => r.kind === "catalog");
  const turnOff = cat[0]!.key;
  expect((await ai(["add", "--off", turnOff, "--yes"], w.o)).ok).toBe(true);
  expect((await readControls(w.home)).catalogOff).toContain(turnOff);
  await ai(["undo"], w.o);
  expect((await readControls(w.home)).catalogOff ?? []).not.toContain(turnOff);
});
