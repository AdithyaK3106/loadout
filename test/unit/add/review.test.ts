import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { listChoices } from "../../../src/core/add/choices";
import { readControls, selected, setCatalog } from "../../../src/core/controls";
import { listPlugins, migratePlugin, restorePlugin } from "../../../src/core/plugins/migrate";
import { inProject, listLocalSkills, adoptSkill } from "../../../src/core/plugins/skills";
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

function world() {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "rev-")));
  dirs.push(d);
  const home = path.join(d, "home"), claude = path.join(d, "claude"), project = path.join(d, "proj");
  const skill = (root: string, name: string) => {
    fs.mkdirSync(path.join(root, name), { recursive: true });
    fs.writeFileSync(path.join(root, name, "SKILL.md"), `---\nname: ${name}\n---\nbody\n`);
  };
  const plugin = path.join(claude, "plugins", "cache", "m", "pure");
  skill(path.join(plugin, "skills"), "one");
  skill(path.join(plugin, "skills"), "two");
  fs.writeFileSync(path.join(claude, "plugins", "installed_plugins.json"), JSON.stringify({ plugins: { "pure@m": [{ scope: "user", installPath: plugin }] } }));
  fs.writeFileSync(path.join(claude, "settings.json"), JSON.stringify({ enabledPlugins: { "pure@m": true } }));
  fs.mkdirSync(path.join(home, "registry"), { recursive: true });
  fs.cpSync("registry/items", path.join(home, "registry", "items"), { recursive: true });
  fs.mkdirSync(project, { recursive: true });
  const o = { ...realOs(), env: { ...process.env, LOADOUT_HOME: home, CLAUDE_CONFIG_DIR: claude, CLAUDE_PROJECT_DIR: project }, cwd: project };
  const settings = () => JSON.parse(fs.readFileSync(path.join(claude, "settings.json"), "utf8"));
  return { d, home, claude, project, plugin, o, p: { home, claude }, skill, settings };
}
const by = (rows: { label: string; note?: string }[], label: string, note = "") => rows.find((r) => r.label === label && (r.note ?? "").includes(note)) as any;

const NO_CHMOD = process.platform === "win32" || process.getuid?.() === 0; // chmod cannot block root
if (NO_CHMOD) console.log("skipping read-only settings test: running as root or on win32");
test.skipIf(NO_CHMOD)("1: a read-only settings file is not rewritten and nothing is copied", async () => {
  const w = world();
  const f = path.join(w.claude, "settings.json");
  fs.chmodSync(f, 0o444);
  await expect(migratePlugin(w.p, w.o, "pure@m")).rejects.toThrow("read-only");
  expect(w.settings().enabledPlugins["pure@m"]).toBe(true);
  expect(fs.existsSync(path.join(w.home, "library"))).toBe(false);
});

test("2: no .bak file appears beside settings, and undo leaves no empty map or recreated folder", async () => {
  const w = world();
  w.skill(path.join(w.project, ".claude", "skills"), "style");
  const [s] = await listLocalSkills(w.claude, w.project);
  const r = await adoptSkill(w.p, w.o, s!);
  expect(fs.readdirSync(path.join(w.project, ".claude")).filter((n) => n.endsWith(".bak"))).toEqual([]);
  expect(fs.existsSync(path.join(w.claude, "settings.json.bak"))).toBe(false);
  await restorePlugin(w.p, w.o, r.key);
  expect(JSON.parse(fs.readFileSync(path.join(w.project, ".claude", "settings.local.json"), "utf8"))).toEqual({});
  const r2 = await adoptSkill(w.p, w.o, s!);
  fs.rmSync(w.project, { recursive: true, force: true });
  await restorePlugin(w.p, w.o, r2.key);
  expect(fs.existsSync(w.project)).toBe(false);
});

test("3: a project skill belongs to its project only", async () => {
  const w = world();
  w.skill(path.join(w.project, ".claude", "skills"), "style");
  const [s] = await listLocalSkills(w.claude, w.project);
  const { id } = await adoptSkill(w.p, w.o, s!);
  expect(inProject(id, w.project)).toBe(true);
  expect(inProject(id, path.join(w.project, "src", "deep"))).toBe(true);
  expect(inProject(id, w.d)).toBe(false);
  expect(inProject("local/user/notes", w.d)).toBe(true);
  expect(inProject("obra/superpowers/brainstorming", w.d)).toBe(true);
});

test("4: a name used in both scopes warns on both rows and starts unticked", async () => {
  const w = world();
  w.skill(path.join(w.claude, "skills"), "style");
  w.skill(path.join(w.project, ".claude", "skills"), "style");
  const rows = await listChoices(w.o);
  for (const note of ["user", "this project"]) expect(by(rows, "style", note)).toMatchObject({ on: false, warn: "also hides the other skill named style" });
});

test("5: when the undo of a changed plugin fails, it is not adopted again", async () => {
  const w = world();
  await migratePlugin(w.p, w.o, "pure@m");
  const rec = path.join(w.home, "state", "plugins-migrated.json");
  const before = fs.readFileSync(rec, "utf8");
  fs.writeFileSync(path.join(w.claude, "settings.json"), "{ broken"); // the undo cannot write
  const rows = await listChoices(w.o);
  const { applyChanges, planChanges } = await import("../../../src/core/add/apply");
  const changed = rows.map((r) => (r.kind === "plugin" ? { ...r, on: true, was: true, wasSkills: ["one", "two"], children: [{ id: "one", label: "one", on: true }, { id: "two", label: "two", on: false }] } : { ...r, on: r.was }));
  const plan = planChanges(changed);
  expect(plan.undo).toHaveLength(1);
  const done = await applyChanges(w.o, plan);
  expect(done).toMatchObject({ failed: 1, adopted: 0 });
  expect(fs.readFileSync(rec, "utf8")).toBe(before);
});

test("6: undoing a 0.2.0 claude.ai record says it must be switched on in claude.ai", async () => {
  const w = world();
  await migratePlugin(w.p, w.o, "pure@m");
  const rec = path.join(w.home, "state", "plugins-migrated.json");
  const r = JSON.parse(fs.readFileSync(rec, "utf8"));
  delete r["pure@m"].switch;
  r["pure@m"].previous = "synced";
  fs.writeFileSync(rec, JSON.stringify(r));
  const { applyChanges } = await import("../../../src/core/add/apply");
  const done = await applyChanges(w.o, { adopt: [], undo: [{ kind: "plugin", key: "pure@m", label: "pure" } as never] });
  expect(done.notes.join(" ")).toContain("switch it back on in claude.ai");
});

test("7: extras declared inside plugin.json are named too", async () => {
  const w = world();
  fs.mkdirSync(path.join(w.plugin, ".claude-plugin"), { recursive: true });
  fs.writeFileSync(path.join(w.plugin, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "pure", mcpServers: { x: {} }, hooks: {} }));
  expect((await listPlugins(w.p))[0]!.extras.sort()).toEqual(["hooks", "mcp.json"]);
});

test("8: a catalog item added in a later release is used", async () => {
  const w = world();
  await setCatalog(w.home, ["oraios/serena"]); // the unticked ones
  const c = await readControls(w.home);
  expect(selected(c, { id: "oraios/serena", trust: "vetted" })).toBe(false);
  expect(selected(c, { id: "new/item", trust: "vetted" })).toBe(true);
});

test("9: someone who already used loadout is not proposed to drop servers and modes", async () => {
  const w = world();
  expect(by(await listChoices(w.o), "ponytail").on).toBe(false);
  fs.mkdirSync(path.join(w.home, "events", "2026-12-01"), { recursive: true });
  const rows = await listChoices(w.o);
  expect(by(rows, "ponytail").on).toBe(true);
  expect(by(rows, "oraios/serena").on).toBe(true);
});

test("control characters in a skill folder name never reach the screen", async () => {
  if (process.platform === "win32") return;
  const w = world();
  w.skill(path.join(w.claude, "skills"), "bad\x1b[2Jname");
  const rows = await listChoices(w.o);
  for (const r of rows) expect(/[\u0000-\u001f\u007f]/.test(r.label)).toBe(false);
});
