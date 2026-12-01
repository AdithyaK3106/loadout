import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { adoptSkill, listLocalSkills, restoreSkill } from "../../../src/core/plugins/skills";
import { loadRegistry, userItemsDir } from "../../../src/core/registry/load";
import { readControls } from "../../../src/core/controls";
import { realOs } from "../../../src/platform/paths";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

function world() {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "adp-")));
  dirs.push(d);
  const home = path.join(d, "home"), claude = path.join(d, "claude"), project = path.join(d, "proj");
  fs.mkdirSync(path.join(home, "registry"), { recursive: true });
  fs.cpSync("registry/items", path.join(home, "registry", "items"), { recursive: true });
  const skill = (root: string, name: string, body = "body") => {
    fs.mkdirSync(path.join(root, name), { recursive: true });
    fs.writeFileSync(path.join(root, name, "SKILL.md"), `---\nname: ${name}\ndescription: The ${name} skill\n---\n${body}\n`);
    return path.join(root, name);
  };
  const o = { ...realOs(), env: { ...process.env, LOADOUT_HOME: home, CLAUDE_CONFIG_DIR: claude }, cwd: d };
  const json = (f: string) => JSON.parse(fs.readFileSync(f, "utf8"));
  return { d, home, claude, project, p: { home, claude }, o, skill, json };
}

test("lists user and project skills and skips loadout's own", async () => {
  const w = world();
  for (const n of ["notes", "load", "loadout-why", "lo-x", "synced"]) w.skill(path.join(w.claude, "skills"), n);
  w.skill(path.join(w.project, ".claude", "skills"), "api-style");
  const l = await listLocalSkills(w.claude, w.project);
  expect(l.map((s) => [s.name, s.scope])).toEqual([["notes", "user"], ["api-style", "project"]]);
  expect((await listLocalSkills(w.claude)).map((s) => s.name)).toEqual(["notes"]);
});

test("adopt copies and switches off by settings, leaving the original untouched; restore undoes it", async () => {
  const w = world();
  const dir = w.skill(path.join(w.claude, "skills"), "notes");
  const before = fs.readFileSync(path.join(dir, "SKILL.md"), "utf8");
  const [s] = await listLocalSkills(w.claude);
  const r = await adoptSkill(w.p, w.o, s!);
  expect(r.key).toBe("skill:user:notes");
  expect(w.json(path.join(w.claude, "settings.json")).skillOverrides).toEqual({ notes: "off" });
  expect(fs.readFileSync(path.join(dir, "SKILL.md"), "utf8")).toBe(before);
  const reg = await loadRegistry(path.join(w.home, "registry", "items"), userItemsDir(w.home));
  expect(reg.items.get(r.id)).toMatchObject({ type: "skill", trust: "community" });
  expect((await readControls(w.home)).trusted).toEqual([r.id]);
  await restoreSkill(w.p, w.o, r.key);
  expect(w.json(path.join(w.claude, "settings.json")).skillOverrides).toBeUndefined();
  expect((await readControls(w.home)).trusted).toEqual([]);
  expect(fs.existsSync(path.join(dir, "SKILL.md"))).toBe(true);
});

test.skipIf(process.platform === "win32")("a symlinked skill folder is copied through the link; the link and its target stay", async () => {
  const w = world();
  const target = w.skill(path.join(w.d, "agents-skills"), "linked");
  fs.mkdirSync(path.join(w.claude, "skills"), { recursive: true });
  fs.symlinkSync(target, path.join(w.claude, "skills", "linked"));
  const [s] = await listLocalSkills(w.claude);
  const r = await adoptSkill(w.p, w.o, s!);
  expect(fs.lstatSync(path.join(w.claude, "skills", "linked")).isSymbolicLink()).toBe(true);
  expect(fs.existsSync(path.join(target, "SKILL.md"))).toBe(true);
  const lib = r.id.replace(/^local\//, "local__").replaceAll("/", "__");
  expect(fs.lstatSync(path.join(w.home, "library", lib)).isDirectory()).toBe(true);
});

test("the same name in both scopes stays two skills; project switch-off goes to settings.local.json", async () => {
  const w = world();
  w.skill(path.join(w.claude, "skills"), "style", "user");
  w.skill(path.join(w.project, ".claude", "skills"), "style", "project");
  const [u, p] = await listLocalSkills(w.claude, w.project);
  const a = await adoptSkill(w.p, w.o, u!);
  const b = await adoptSkill(w.p, w.o, p!);
  expect(a.id).not.toBe(b.id);
  expect(w.json(path.join(w.project, ".claude", "settings.local.json")).skillOverrides).toEqual({ style: "off" });
  expect(fs.existsSync(path.join(w.project, ".claude", "settings.json"))).toBe(false);
  await restoreSkill(w.p, w.o, b.key);
  const reg = await loadRegistry(path.join(w.home, "registry", "items"), userItemsDir(w.home));
  expect(reg.items.has(a.id)).toBe(true);
  expect(reg.items.has(b.id)).toBe(false);
});

test("restoring something never adopted is an error", async () => {
  const w = world();
  await expect(restoreSkill(w.p, w.o, "skill:user:nope")).rejects.toThrow("not migrated");
});
