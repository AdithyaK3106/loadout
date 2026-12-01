import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type ActCtx, activateSkills, gcLinks, libraryDir, linkName, releaseSession } from "../../../src/core/activators/skills";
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
