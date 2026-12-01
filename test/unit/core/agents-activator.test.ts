import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { activateAgents, agentLibraryFile } from "../../../src/core/activators/agents";
import { type ActCtx, activateSkills, gcLinks, releaseSession } from "../../../src/core/activators/skills";
import { withName } from "../../../src/platform/links";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const AGENT = "anthropics/code-reviewer";
const SKILL = "obra/superpowers/test-driven-development";
function setup() {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "agt-")));
  dirs.push(d);
  const home = path.join(d, "home");
  const claude = path.join(d, "claude");
  fs.cpSync("test/fixtures/library", path.join(home, "library"), { recursive: true });
  const ctx = (sessionId: string, pid = process.pid): ActCtx => ({ home, claude, sessionId, pid });
  const links = () => JSON.parse(fs.readFileSync(path.join(home, "state", "links.json"), "utf8"));
  return { home, claude, ctx, links, agents: path.join(claude, "agents"), skills: path.join(claude, "skills") };
}

describe("activateAgents", () => {
  test("places lo-<slug>.md and records a ref", async () => {
    const t = setup();
    const out = await activateAgents([AGENT], t.ctx("A"));
    expect(out).toHaveLength(1);
    expect(out[0]!.name).toBe("lo-anthropics-code-reviewer");
    expect(out[0]!.path).toBe(path.join(t.agents, "lo-anthropics-code-reviewer.md"));
    expect(fs.readFileSync(out[0]!.path, "utf8")).toBe(fs.readFileSync(agentLibraryFile(t.home, AGENT), "utf8"));
    expect(t.links().links["lo-anthropics-code-reviewer"]).toMatchObject({ kind: "agent", refs: [{ session_id: "A" }] });
  });
  test("two sessions share one file; it stays until the last release", async () => {
    const t = setup();
    await activateAgents([AGENT], t.ctx("A"));
    await activateAgents([AGENT], t.ctx("B"));
    await releaseSession(t.ctx("A"));
    expect(fs.existsSync(path.join(t.agents, "lo-anthropics-code-reviewer.md"))).toBe(true);
    await releaseSession(t.ctx("B"));
    expect(fs.existsSync(path.join(t.agents, "lo-anthropics-code-reviewer.md"))).toBe(false);
    expect(t.links().links).toEqual({});
  });
  test("a file the user edited is kept on release", async () => {
    const t = setup();
    const [a] = await activateAgents([AGENT], t.ctx("A"));
    fs.appendFileSync(a!.path, "\nmine\n");
    await releaseSession(t.ctx("A"));
    expect(fs.existsSync(a!.path)).toBe(true);
  });
  test("gc releases a dead pid's agent", async () => {
    const t = setup();
    await activateAgents([AGENT], t.ctx("A", 99999999));
    await gcLinks(t.ctx("B"), () => false);
    expect(fs.existsSync(path.join(t.agents, "lo-anthropics-code-reviewer.md"))).toBe(false);
  });
  test("a user's own file at the name is never overwritten", async () => {
    const t = setup();
    fs.mkdirSync(t.agents, { recursive: true });
    fs.writeFileSync(path.join(t.agents, "lo-anthropics-code-reviewer.md"), "theirs");
    expect(await activateAgents([AGENT], t.ctx("A"))).toEqual([]);
    expect(fs.readFileSync(path.join(t.agents, "lo-anthropics-code-reviewer.md"), "utf8")).toBe("theirs");
  });
  test("orphan from a failed links.json write is adopted (L-1)", async () => {
    const t = setup();
    fs.mkdirSync(t.agents, { recursive: true });
    fs.copyFileSync(agentLibraryFile(t.home, AGENT), path.join(t.agents, "lo-anthropics-code-reviewer.md"));
    expect(await activateAgents([AGENT], t.ctx("A"))).toHaveLength(1);
  });
  test("an entry whose file was deleted is placed again (L-2)", async () => {
    const t = setup();
    const [a] = await activateAgents([AGENT], t.ctx("A"));
    fs.rmSync(a!.path);
    const [b] = await activateAgents([AGENT], t.ctx("B"));
    expect(fs.existsSync(b!.path)).toBe(true);
  });
  test("missing library file is skipped, not thrown", async () => {
    const t = setup();
    expect(await activateAgents(["nope/none"], t.ctx("A"))).toEqual([]);
  });
});

describe("skills, slice 1 follow-ups", () => {
  test("orphan skill link is adopted (L-1)", async () => {
    const t = setup();
    const [a] = await activateSkills([SKILL], t.ctx("A"));
    fs.rmSync(path.join(t.home, "state", "links.json")); // links.json write "failed"
    const [b] = await activateSkills([SKILL], t.ctx("B"));
    expect(b!.name).toBe(a!.name);
  });
  test("deleted skill link is made again (L-2)", async () => {
    const t = setup();
    const [a] = await activateSkills([SKILL], t.ctx("A"));
    fs.rmSync(path.dirname(a!.path), { recursive: true, force: true });
    const [b] = await activateSkills([SKILL], t.ctx("B"));
    expect(fs.existsSync(b!.path)).toBe(true);
  });
});

describe("review fixes", () => {
  test("frontmatter name is rewritten to the link name", async () => {
    const t = setup();
    fs.writeFileSync(agentLibraryFile(t.home, "x/upstream"), "---\nname: code-reviewer\ndescription: d\n---\nbody\n");
    const [a] = await activateAgents(["x/upstream"], t.ctx("A"));
    expect(fs.readFileSync(a!.path, "utf8")).toBe("---\nname: lo-x-upstream\ndescription: d\n---\nbody\n");
  });
  test("a file with no frontmatter gets one", () => {
    expect(withName("hi\n", "lo-a")).toBe("---\nname: lo-a\n---\nhi\n");
    expect(withName("---\ndescription: d\n---\nhi", "lo-a")).toBe("---\nname: lo-a\ndescription: d\n---\nhi");
  });
  test("re-placed file stores the new sha, so release removes it", async () => {
    const t = setup();
    const [a] = await activateAgents([AGENT], t.ctx("A"));
    fs.rmSync(a!.path);
    fs.appendFileSync(agentLibraryFile(t.home, AGENT), "more\n"); // library updated meanwhile
    await activateAgents([AGENT], t.ctx("B"));
    await releaseSession(t.ctx("A"));
    await releaseSession(t.ctx("B"));
    expect(fs.existsSync(a!.path)).toBe(false);
  });
  test("no temp file is left in agents/", async () => {
    const t = setup();
    await activateAgents([AGENT], t.ctx("A"));
    expect(fs.readdirSync(t.agents).filter((n) => n.endsWith(".tmp"))).toEqual([]);
  });
});
