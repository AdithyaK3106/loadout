import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type ActCtx, activateSkills, gcLinks, libraryDir, linkName, releaseSession } from "../../../src/core/activators/skills";
import { libKey, validId } from "../../../src/core/types";
import { LINK_NAME } from "../../../src/platform/links";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const ID = "obra/superpowers/test-driven-development";
function setup() {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "act-")));
  dirs.push(d);
  const home = path.join(d, "home");
  const claude = path.join(d, "claude");
  fs.cpSync("test/fixtures/library", path.join(home, "library"), { recursive: true });
  const ctx = (sessionId: string, pid = process.pid): ActCtx => ({ home, claude, sessionId, pid });
  const links = () => JSON.parse(fs.readFileSync(path.join(home, "state", "links.json"), "utf8"));
  return { home, claude, ctx, links, skills: path.join(claude, "skills") };
}

describe("linkName", () => {
  test("matches LINK_NAME", () => {
    const n = linkName("Obra/Test.Driven_Development");
    expect(n).toBe("lo-obra-test-driven-development");
    expect(LINK_NAME.test(n)).toBe(true);
  });
  test("long ids truncate to <=51 chars and stay distinct", () => {
    const a = "a".repeat(79) + "x";
    const b = "a".repeat(79) + "y";
    expect(linkName(a).length).toBeLessThanOrEqual(51);
    expect(linkName(a)).not.toBe(linkName(b));
    expect(LINK_NAME.test(linkName(a))).toBe(true);
  });
  test("libraryDir swaps / for __", () => {
    expect(libraryDir("/h", "a/b")).toBe(path.join("/h", "library", "a__b"));
  });
});

describe("activateSkills", () => {
  test("links the skill and records a ref", async () => {
    const t = setup();
    const out = await activateSkills([ID], t.ctx("A"));
    expect(out).toHaveLength(1);
    expect(out[0]!.path).toBe(path.join(t.skills, out[0]!.name, "SKILL.md"));
    expect(fs.existsSync(out[0]!.path)).toBe(true);
    expect(t.links().links[out[0]!.name].refs[0]).toMatchObject({ session_id: "A", pid: process.pid });
  });

  test("refcount: link survives release of A, goes with B", async () => {
    const t = setup();
    const [r] = await activateSkills([ID], t.ctx("A"));
    await activateSkills([ID], t.ctx("B"));
    await releaseSession(t.ctx("A"));
    expect(fs.existsSync(r!.path)).toBe(true);
    await releaseSession(t.ctx("B"));
    expect(fs.existsSync(path.dirname(r!.path))).toBe(false);
    expect(t.links().links).toEqual({});
  });

  test("gc drops refs of dead pids and the orphan link", async () => {
    const t = setup();
    const [r] = await activateSkills([ID], t.ctx("A", 999999));
    await gcLinks(t.ctx("Z"), () => false);
    expect(fs.existsSync(path.dirname(r!.path))).toBe(false);
    expect(t.links().links).toEqual({});
  });

  test("gc keeps links with a live ref", async () => {
    const t = setup();
    const [r] = await activateSkills([ID], t.ctx("A"));
    await gcLinks(t.ctx("Z"), () => true);
    expect(fs.existsSync(r!.path)).toBe(true);
  });

  test("missing library folder returns [] without throwing", async () => {
    const t = setup();
    expect(await activateSkills(["no/such-skill"], t.ctx("A"))).toEqual([]);
  });
});

describe("one id rule (D)", () => {
  test("libKey is collision-free and keeps names of ids that already worked", () => {
    expect(libKey("a/b")).toBe("a__b");
    expect(libKey("my_skill")).toBe("my_skill");
    const ids = ["a/b", "a__b", "a_/b", "a/_b", "_a/b", "a_", "_a", "a__", "a/b/", "x_u", "x/u", "_ux", "skills/_shared/foo", "skills/__shared/foo"].filter(validId);
    expect(new Set(ids.map(libKey)).size).toBe(ids.length);
    expect(libKey("a__b")).not.toBe(libKey("a/b"));
  });
  test("ids with _ next to _ or / are accepted and activate", async () => {
    const t = setup();
    for (const id of ["skills/_shared/foo", "foo_/bar", "my__skill"]) {
      expect(validId(id)).toBe(true);
      fs.mkdirSync(libraryDir(t.home, id), { recursive: true });
      fs.writeFileSync(path.join(libraryDir(t.home, id), "SKILL.md"), "---\nname: x\ndescription: d\n---\n");
      const out = await activateSkills([id], t.ctx("A"));
      expect(out, id).toHaveLength(1);
      expect(fs.existsSync(out[0]!.path)).toBe(true);
    }
    for (const bad of ["", "a/../b", "a//b", "./a", "a b", "a/.."]) expect(validId(bad), bad).toBe(false);
  });
});
