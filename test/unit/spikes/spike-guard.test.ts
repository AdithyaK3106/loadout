import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Os } from "../../../src/platform/paths";
import { type GuardDeps, backupReal, diff, guardAfter, guardDeps, guardTrip, readKeys, restoreReal, snapshot } from "../../spikes/harness/guard";

const OS: Os = { platform: "linux", env: {}, homedir: "/h", cwd: "/h" };

function fakeFs(files: Record<string, string>, dirs: Record<string, string[]> = {}): GuardDeps {
  return {
    readFile: async (p) => files[p],
    readdir: async (p) => dirs[p],
  };
}
const claudeJson = (o: unknown) => JSON.stringify(o);
const base = () => ({
  "/h/.claude/settings.json": "{}",
  "/h/.claude.json": claudeJson({ numStartups: 1, projects: { "/p": { history: [] } } }),
});
const change = async (
  a: { files: Record<string, string>; dirs?: Record<string, string[]> },
  b: { files: Record<string, string>; dirs?: Record<string, string[]> },
  o: Os = OS,
) => diff(await snapshot(o, fakeFs(a.files, a.dirs)), await snapshot(o, fakeFs(b.files, b.dirs)));

describe("guard with fake fs", () => {
  test("identical gives empty diff", async () => {
    expect(await change({ files: base() }, { files: base() })).toEqual([]);
  });

  test("volatile changes give empty diff", async () => {
    const a = { files: { ...base(), "/h/.claude/history.jsonl": "a" }, dirs: { "/h/.claude/projects": ["x"] } };
    const b = {
      files: {
        ...base(),
        "/h/.claude.json": claudeJson({ numStartups: 2, projects: { "/p": { history: ["hi"] } } }),
        "/h/.claude/history.jsonl": "b",
      },
      dirs: { "/h/.claude/projects": ["x", "y"] },
    };
    expect(await change(a, b)).toEqual([]);
  });

  test("settings.json content change is reported", async () => {
    const d = await change({ files: base() }, { files: { ...base(), "/h/.claude/settings.json": '{"a":1}' } });
    expect(d).toContain("/h/.claude/settings.json");
  });

  test("settings.json appearing is reported", async () => {
    const { ["/h/.claude/settings.json"]: _, ...rest } = base();
    expect((await change({ files: rest }, { files: base() })).length).toBeGreaterThan(0);
  });

  test("new top-level mcpServers entry is reported", async () => {
    const d = await change(
      { files: base() },
      { files: { ...base(), "/h/.claude.json": claudeJson({ mcpServers: { a: {} }, projects: {} }) } },
    );
    expect(d.length).toBeGreaterThan(0);
  });

  test("new per-project mcpServers entry is reported", async () => {
    const d = await change(
      { files: base() },
      { files: { ...base(), "/h/.claude.json": claudeJson({ projects: { "/p": { mcpServers: { a: {} } } } }) } },
    );
    expect(d.length).toBeGreaterThan(0);
  });

  test("enabledPlugins change is reported", async () => {
    const d = await change(
      { files: base() },
      { files: { ...base(), "/h/.claude.json": claudeJson({ enabledPlugins: { a: true } }) } },
    );
    expect(d.length).toBeGreaterThan(0);
  });

  test("new skills entry is reported", async () => {
    const d = await change({ files: base(), dirs: { "/h/.claude/skills": ["a"] } }, { files: base(), dirs: { "/h/.claude/skills": ["a", "b"] } });
    expect(d.length).toBeGreaterThan(0);
  });

  test("content edit in hooks/ or skills/<name>/ is reported", async () => {
    const dirs = { "/h/.claude/hooks": ["pre.sh"], "/h/.claude/skills": ["z"], "/h/.claude/skills/z": ["SKILL.md"] };
    const files = { ...base(), "/h/.claude/hooks/pre.sh": "a", "/h/.claude/skills/z/SKILL.md": "a" };
    const d = await change({ files, dirs }, { files: { ...files, "/h/.claude/hooks/pre.sh": "b", "/h/.claude/skills/z/SKILL.md": "b" }, dirs });
    expect(d).toEqual(["/h/.claude/hooks/pre.sh", "/h/.claude/skills/z/SKILL.md"]);
  });

  test("plugins/*.json change is reported, plugins/cache never read", async () => {
    const read: string[] = [];
    const deps = (files: Record<string, string>): GuardDeps => ({
      readFile: async (p) => (read.push(p), files[p]),
      readdir: async (p) => (p === "/h/.claude/plugins" ? ["installed_plugins.json", "cache"] : undefined),
    });
    const a = await snapshot(OS, deps({ "/h/.claude/plugins/installed_plugins.json": "1" }));
    const b = await snapshot(OS, deps({ "/h/.claude/plugins/installed_plugins.json": "2" }));
    expect(diff(a, b)).toContain("/h/.claude/plugins/installed_plugins.json");
    expect(read.some((p) => p.includes("/cache"))).toBe(false);
  });

  test("CLAUDE_CONFIG_DIR hashes /c/settings.json and both .claude.json files", async () => {
    const o: Os = { ...OS, env: { CLAUDE_CONFIG_DIR: "/c" } };
    const s = await snapshot(o, fakeFs({}));
    const keys = Object.keys(s);
    expect(keys).toContain("/c/settings.json");
    expect(keys).toContain("/h/.claude.json#config");
    expect(keys).toContain("/c/.claude.json#config");
  });

  test("unparseable .claude.json is keyed unparseable", async () => {
    const s = await snapshot(OS, fakeFs({ "/h/.claude.json": "{nope" }));
    expect(s["/h/.claude.json#config"]).toBe("unparseable");
  });
});

describe("clean runner", () => {
  test("no .claude and no .claude.json: no trip", async () => {
    const before = await snapshot(OS, fakeFs({}));
    expect(diff(before, await snapshot(OS, fakeFs({})))).toEqual([]);
  });
});

describe("guard with real fs", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  test("edit under a temp HOME is detected", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "guard-"));
    dirs.push(home);
    fs.mkdirSync(path.join(home, ".claude"));
    const f = path.join(home, ".claude", "settings.json");
    fs.writeFileSync(f, "{}");
    const o: Os = { platform: process.platform, env: {}, homedir: home, cwd: home };
    const before = await snapshot(o, guardDeps);
    fs.writeFileSync(f, '{"x":1}');
    expect(diff(before, await snapshot(o, guardDeps))).toContain(f);
  });
});

describe("synced and store coverage", () => {
  test("synced manifest change", async () => {
    const dirs = { "/h/.claude/plugins/synced": ["acct"] };
    const m = "/h/.claude/plugins/synced/acct/manifest.json";
    const d = await change({ files: { ...base(), [m]: "1" }, dirs }, { files: { ...base(), [m]: "2" }, dirs });
    expect(d).toEqual([m]);
  });
  test("store listing change", async () => {
    const d = await change({ files: base(), dirs: { "/h/.claude/plugins/store": ["a"] } }, { files: base(), dirs: { "/h/.claude/plugins/store": ["a", "b"] } });
    expect(d).toEqual(["/h/.claude/plugins/store/"]);
  });
});

describe("backup, trip and restore on a tmp tree", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const d of roots.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });
  const w = (f: string, v: unknown) => fs.writeFileSync(f, typeof v === "string" ? v : JSON.stringify(v, null, 2));
  const r = (f: string) => JSON.parse(fs.readFileSync(f, "utf8"));
  function tree() {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "guard-bk-"));
    roots.push(home);
    const cfg = path.join(home, "cfg");
    fs.mkdirSync(path.join(cfg, "plugins", "synced", "acct"), { recursive: true });
    const o: Os = { platform: process.platform, env: { CLAUDE_CONFIG_DIR: cfg }, homedir: home, cwd: home };
    const f = {
      settings: path.join(cfg, "settings.json"),
      local: path.join(cfg, "settings.local.json"),
      reg: path.join(cfg, "plugins", "installed_plugins.json"),
      man: path.join(cfg, "plugins", "synced", "acct", "manifest.json"),
      user: path.join(home, ".claude.json"),
      cfgJson: path.join(cfg, ".claude.json"),
    };
    w(f.settings, { enabledPlugins: { a: true }, theme: "x" });
    w(f.local, { local: 1 });
    w(f.reg, { v: 1 });
    w(f.man, { m: 1 });
    w(f.user, { enabledPlugins: { u: true }, mcpServers: { s: {} }, projects: { "/p": { n: 1 } }, account: "acc" });
    w(f.cfgJson, { mcpServers: { c: {} }, other: 5 });
    return { home, o, f };
  }
  const state = (files: string[]) => files.map((x) => `${fs.readFileSync(x, "utf8")}@${fs.statSync(x).mtimeMs}`);

  test("readKeys: present and absent", async () => {
    const { o, f } = tree();
    const k = await readKeys(o);
    expect(k[`${f.settings}#enabledPlugins`]).toEqual({ a: true });
    expect(k[`${f.user}#mcpServers`]).toEqual({ s: {} });
    expect(k[`${f.cfgJson}#enabledPlugins`]).toBeUndefined();
    expect(Object.keys(k)).toContain(`${f.cfgJson}#enabledPlugins`);
  });

  test("backup mode 0600, 0700 folder, no whole .claude.json", async () => {
    const { home, o, f } = tree();
    const dir = path.join(home, "bk");
    const b = await backupReal(dir, o);
    if (process.platform !== "win32") {
      expect(fs.statSync(b).mode & 0o777).toBe(0o600);
      expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    }
    const j = r(b);
    expect(j.keys[`${f.settings}#enabledPlugins`]).toEqual({ a: true });
    expect(j.reference[f.local]).toContain("local");
    expect(j.reference[f.man]).toContain("m");
    expect(fs.readFileSync(b, "utf8")).not.toContain("account");
    expect(await backupReal(dir, o)).not.toBe(b);
  });

  test("guard trip writes nothing", async () => {
    const { home, o, f } = tree();
    const b = await backupReal(path.join(home, "bk"), o);
    const before = await snapshot(o);
    w(f.settings, { enabledPlugins: { a: false }, theme: "x" });
    w(f.local, { local: 2 });
    const changed = diff(before, await snapshot(o));
    const all = Object.values(f);
    const bytes = state(all);
    const report = await guardTrip(changed, b, o);
    expect(state(all)).toEqual(bytes);
    expect(report).toContain(f.local);
    expect(report).toContain(`${f.settings}#enabledPlugins`);
    expect(report).toContain(b);
    expect(report).toContain(`bun run spike --restore ${b}`);
    expect(await guardTrip(changed, undefined, o)).toContain("no backup");
  });

  test("restore: unrelated key preserved, .claude.json other keys kept, diff shown before write, others never written", async () => {
    const { home, o, f } = tree();
    const b = await backupReal(path.join(home, "bk"), o);
    w(f.settings, { enabledPlugins: { a: false }, theme: "x", added: 1 });
    w(f.user, { enabledPlugins: { u: false }, mcpServers: { s: {} }, projects: { "/p": { n: 2 } }, account: "acc2" });
    w(f.local, { local: 9 });
    w(f.reg, { v: 9 });
    w(f.man, { m: 9 });
    const untouched = state([f.local, f.reg, f.man, f.cfgJson]);
    const log: string[] = [];
    const wrote = await restoreReal(b, o, (l) => log.push(l), true);
    expect(wrote.sort()).toEqual([`${f.settings}#enabledPlugins`, `${f.user}#enabledPlugins`].sort());
    expect(r(f.settings)).toEqual({ enabledPlugins: { a: true }, theme: "x", added: 1 });
    expect(r(f.user)).toEqual({ enabledPlugins: { u: true }, mcpServers: { s: {} }, projects: { "/p": { n: 2 } }, account: "acc2" });
    expect(state([f.local, f.reg, f.man, f.cfgJson])).toEqual(untouched);
    expect(log.length).toBe(2);
    expect(log[0]).toContain("->");
    expect(await restoreReal(b, o, () => {}, true)).toEqual([]);
  });

  // WR-10: backups hold secrets; one is kept only when the guard trips.
  test("guardAfter deletes the backup on a clean check and keeps it on a trip", async () => {
    const { home, o, f } = tree();
    const clean = await backupReal(path.join(home, "bk"), o);
    expect(await guardAfter(await snapshot(o), clean, o)).toBeUndefined();
    expect(fs.existsSync(clean)).toBe(false);
    const kept = await backupReal(path.join(home, "bk"), o);
    const before = await snapshot(o);
    w(f.local, { local: 3 });
    const report = await guardAfter(before, kept, o);
    expect(report).toContain("plaintext secrets");
    expect(report).toContain(kept);
    expect(fs.existsSync(kept)).toBe(true);
    if (process.platform !== "win32") expect(fs.statSync(kept).mode & 0o777).toBe(0o600);
  });

  // WR-03: a trip that --restore cannot undo must say so, not promise an undo.
  test("guard trip names what --restore cannot undo", async () => {
    const { home, o, f } = tree();
    const b = await backupReal(path.join(home, "bk"), o);
    const before = await snapshot(o);
    w(f.reg, { v: 2 });
    w(f.user, { enabledPlugins: { u: true }, mcpServers: { s: {} }, projects: { "/p": { n: 1, mcpServers: { leak: {} } } }, account: "acc" });
    const report = await guardTrip(diff(before, await snapshot(o)), b, o);
    expect(report).toContain("changed among those:\n  none\n");
    expect(report).toContain("does NOT undo");
    const manual = report.slice(report.indexOf("fix these by hand"));
    expect(manual).toContain(`  ${f.reg}\n`);
    expect(manual).toContain(`  ${f.user}#config\n`);
    expect(report).not.toContain("--restore " + b);
  });

  // WR-02: without --yes nothing is written; a file that changes mid-restore stops it.
  test("restore without write is a dry run: logs the diff, returns keys, writes nothing", async () => {
    const { home, o, f } = tree();
    const b = await backupReal(path.join(home, "bk"), o);
    w(f.settings, { enabledPlugins: { a: false }, theme: "x" });
    const all = Object.values(f);
    const bytes = state(all);
    const log: string[] = [];
    expect(await restoreReal(b, o, (l) => log.push(l))).toEqual([`${f.settings}#enabledPlugins`]);
    expect(log[0]).toContain("->");
    expect(state(all)).toEqual(bytes);
  });

  test("restore refuses and writes nothing when a file changes after it was read", async () => {
    const { home, o, f } = tree();
    const b = await backupReal(path.join(home, "bk"), o);
    w(f.settings, { enabledPlugins: { a: false }, theme: "x" });
    w(f.user, { enabledPlugins: { u: false }, projects: {} });
    let once = false;
    const live = (l: string) => { if (l.startsWith(`${f.user}#`) && !once) { once = true; w(f.user, { enabledPlugins: { u: false }, projects: { "/new": {} } }); } }; // a live Claude Code write
    const bytes = () => state([f.settings]);
    const before = bytes();
    await expect(restoreReal(b, o, live, true)).rejects.toThrow("changed while restoring");
    expect(bytes()).toEqual(before);
    expect(r(f.user).projects).toEqual({ "/new": {} });
  });

  // CR-03: a broken or non-object target must never be replaced with a few keys.
  for (const [label, text] of [["trailing comma", '{"projects":{"/p":{}},"oauthAccount":{"a":1},}'], ["array", "[]"], ["string", '"x"'], ["null", "null"]]) {
    test(`restore refuses and writes nothing when .claude.json is ${label}`, async () => {
      const { home, o, f } = tree();
      const b = await backupReal(path.join(home, "bk"), o);
      w(f.settings, { enabledPlugins: { a: false }, theme: "x" }); // restorable, listed before .claude.json
      w(f.user, text);
      const all = Object.values(f);
      const bytes = state(all);
      await expect(restoreReal(b, o, () => {}, true)).rejects.toThrow("nothing was written");
      expect(state(all)).toEqual(bytes);
    });
  }

  test("restore deletes a key the backup lacked", async () => {
    const { home, o, f } = tree();
    const b = await backupReal(path.join(home, "bk"), o);
    w(f.cfgJson, { mcpServers: { c: {} }, other: 5, enabledPlugins: { z: 1 } });
    expect(await restoreReal(b, o, () => {}, true)).toEqual([`${f.cfgJson}#enabledPlugins`]);
    expect(r(f.cfgJson)).toEqual({ mcpServers: { c: {} }, other: 5 });
  });
});
