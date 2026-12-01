import { afterEach, describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { enabledPluginNames, listPlugins, migratePlugin, restorePlugin, stillOnAfterMigrate } from "../../../src/core/plugins/migrate";
import { pluginsCmd } from "../../../src/cli/plugins";
import { readControls } from "../../../src/core/controls";
import { activateSkills } from "../../../src/core/activators/skills";
import { loadRegistry, userItemsDir } from "../../../src/core/registry/load";
import { readLock, verifyItems } from "../../../src/core/registry/lock";
import { realOs } from "../../../src/platform/paths";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

function world(opts: { extras?: string[]; link?: boolean } = {}) {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "plg-")));
  dirs.push(d);
  const home = path.join(d, "home");
  const claude = path.join(d, "claude");
  const inst = path.join(claude, "plugins", "cache", "mkt", "fancy", "1.0");
  for (const [n, desc] of [["alpha-skill", "Does alpha things for you"], ["beta", "Does beta\\nthings"]]) {
    fs.mkdirSync(path.join(inst, "skills", n!), { recursive: true });
    fs.writeFileSync(path.join(inst, "skills", n!, "SKILL.md"), `---\nname: ${n}\ndescription: "${desc}"\n---\nbody\n`);
  }
  for (const x of opts.extras ?? []) fs.mkdirSync(path.join(inst, x), { recursive: true });
  if (opts.link) fs.symlinkSync("/etc/hostname", path.join(inst, "skills", "beta", "evil"));
  fs.mkdirSync(path.join(claude, "plugins"), { recursive: true });
  fs.writeFileSync(path.join(claude, "plugins", "installed_plugins.json"), JSON.stringify({ version: 2, plugins: { "fancy@mkt": [{ scope: "user", installPath: inst }], "gone@mkt": [{ scope: "user", installPath: path.join(d, "outside") }] } }));
  fs.writeFileSync(path.join(claude, "settings.json"), JSON.stringify({ theme: "dark", enabledPlugins: { "fancy@mkt": true, "gone@mkt": true, "bad key": true } }));
  fs.mkdirSync(path.join(home, "registry"), { recursive: true });
  fs.cpSync("registry/items", path.join(home, "registry", "items"), { recursive: true });
  const o = { ...realOs(), env: { ...process.env, LOADOUT_HOME: home, CLAUDE_CONFIG_DIR: claude }, cwd: d };
  const settings = () => JSON.parse(fs.readFileSync(path.join(claude, "settings.json"), "utf8"));
  return { d, home, claude, p: { home, claude }, o, settings };
}

function synced0(w: ReturnType<typeof world>) {
  const acct = path.join(w.claude, "plugins", "synced", "a1");
  fs.mkdirSync(path.join(acct, "sales", "skills", "pitch"), { recursive: true });
  fs.writeFileSync(path.join(acct, "sales", "skills", "pitch", "SKILL.md"), "---\nname: pitch\n---\nv1\n");
  fs.writeFileSync(path.join(acct, "manifest.json"), JSON.stringify({ plugins: [{ name: "sales", marketplaceName: "acct" }] }));
}

describe("plugin migration", () => {
  test("list shows enabled plugins with skills and ignores bad keys and paths outside the plugins folder", async () => {
    const w = world({ extras: ["commands"] });
    const l = await listPlugins(w.p);
    expect(l.map((x) => x.key)).toEqual(["fancy@mkt", "gone@mkt"]);
    expect(l[0]!.skills.map((s) => s.name).sort()).toEqual(["alpha-skill", "beta"]);
    expect(l[0]!.skills.find((s) => s.name === "beta")!.description).toBe("Does beta things");
    expect(l[0]!.extras).toEqual(["commands"]);
    expect(await enabledPluginNames(w.claude)).toEqual(["fancy", "gone"]); // DOGFOOD #36: names for phase modes
    expect(l[1]!.skills).toEqual([]); // installPath outside <claude>/plugins is never read
  });

  test("list with a project folder adds project and local settings, later files winning", async () => {
    const w = world();
    const proj = path.join(w.d, "proj");
    fs.mkdirSync(path.join(proj, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(proj, ".claude", "settings.json"), JSON.stringify({ enabledPlugins: { "proj@mkt": true, "fancy@mkt": false } }));
    fs.writeFileSync(path.join(proj, ".claude", "settings.local.json"), JSON.stringify({ enabledPlugins: { "loc@mkt": true } }));
    const l = await listPlugins(w.p, proj);
    expect(l.map((x) => [x.key, x.enabled])).toEqual([["fancy@mkt", false], ["gone@mkt", true], ["proj@mkt", true], ["loc@mkt", true]]);
    expect((await listPlugins(w.p)).map((x) => x.key)).toEqual(["fancy@mkt", "gone@mkt"]);
  });

  test("`plugins list` from a project subfolder reads the project root and tags project-only plugins (dogfood #25)", async () => {
    const w = world();
    const proj = path.join(w.d, "proj");
    fs.mkdirSync(path.join(proj, ".claude"), { recursive: true });
    fs.mkdirSync(path.join(proj, "src", "deep"), { recursive: true });
    fs.writeFileSync(path.join(proj, ".claude", "settings.json"), JSON.stringify({ enabledPlugins: { "proj@mkt": true } }));
    const env = { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, CLAUDE_PROJECT_DIR: process.env.CLAUDE_PROJECT_DIR, LOADOUT_HOME: process.env.LOADOUT_HOME };
    Object.assign(process.env, { CLAUDE_CONFIG_DIR: w.claude, CLAUDE_PROJECT_DIR: path.join(proj, "src", "deep"), LOADOUT_HOME: w.home });
    const lines: string[] = [];
    const spy = spyOn(process.stdout, "write").mockImplementation((s) => (lines.push(String(s)), true));
    try {
      expect(await pluginsCmd(["list"])).toBe(0);
    } finally {
      spy.mockRestore();
      for (const [k, v] of Object.entries(env)) v === undefined ? delete process.env[k] : (process.env[k] = v);
    }
    const text = lines.join("");
    expect(text).toContain("on   proj@mkt  0 skill(s)  (project settings: cannot be migrated)");
    expect(text).toMatch(/on {3}fancy@mkt {2}2 skill\(s\)\n/);
  });

  test("migrate copies skills, writes registry items, switches the plugin off, rebuilds the lock; restore undoes it all", async () => {
    const w = world();
    const r = await migratePlugin(w.p, w.o, "fancy@mkt");
    expect(r.items.sort()).toEqual(["plugin/fancy-mkt/alpha-skill", "plugin/fancy-mkt/beta"]);
    expect(w.settings().enabledPlugins["fancy@mkt"]).toBe(false);
    expect(w.settings().theme).toBe("dark");
    expect(fs.readFileSync(path.join(w.home, "library", "plugin__fancy-mkt__alpha-skill", "SKILL.md"), "utf8")).toContain("alpha");
    const reg = await loadRegistry(path.join(w.home, "registry", "items"), userItemsDir(w.home));
    expect(reg.warnings).toEqual([]);
    expect(reg.items.get("plugin/fancy-mkt/alpha-skill")).toMatchObject({ type: "skill", tier: "dormant", summary: "Does alpha things for you" });
    expect(reg.index.some((e) => e[0] === "plugin/fancy-mkt/beta")).toBe(true);
    const lock = await readLock(w.home);
    expect((await verifyItems(r.items, reg, lock, w.home)).ok.sort()).toEqual(r.items.sort());
    const back = await restorePlugin(w.p, w.o, "fancy@mkt");
    expect(back.removed.sort()).toEqual(r.items.sort());
    expect(w.settings().enabledPlugins["fancy@mkt"]).toBe(true);
    expect(fs.existsSync(path.join(w.home, "library", "plugin__fancy-mkt__beta"))).toBe(false);
    expect((await loadRegistry(path.join(w.home, "registry", "items"), userItemsDir(w.home))).items.has("plugin/fancy-mkt/beta")).toBe(false);
  });

  test("a plugin that also has commands, agents or hooks is refused without force", async () => {
    const w = world({ extras: ["hooks"] });
    await expect(migratePlugin(w.p, w.o, "fancy@mkt")).rejects.toThrow("hooks");
    expect(w.settings().enabledPlugins["fancy@mkt"]).toBe(true);
    expect((await migratePlugin(w.p, w.o, "fancy@mkt", { force: true })).items).toHaveLength(2);
  });

  test.skipIf(process.platform === "win32")("a skill folder that holds a link stops the whole migration: nothing changes, the plugin stays on", async () => {
    const w = world({ link: true });
    await expect(migratePlugin(w.p, w.o, "fancy@mkt")).rejects.toThrow("link");
    expect(w.settings().enabledPlugins["fancy@mkt"]).toBe(true);
    expect(fs.existsSync(path.join(w.home, "library", "plugin__fancy-mkt__alpha-skill"))).toBe(false);
    expect(fs.existsSync(path.join(w.home, "registry", "user-items", "plugin__fancy-mkt__alpha-skill.yaml"))).toBe(false);
    expect((await readControls(w.home)).trusted).toEqual([]);
  });

  test("the same plugin name from two marketplaces never shares ids; names that collapse are refused", async () => {
    const w = world();
    const inst2 = path.join(w.claude, "plugins", "cache", "mkt2", "fancy", "1.0");
    fs.cpSync(path.join(w.claude, "plugins", "cache", "mkt", "fancy", "1.0"), inst2, { recursive: true });
    const inst = JSON.parse(fs.readFileSync(path.join(w.claude, "plugins", "installed_plugins.json"), "utf8"));
    inst.plugins["fancy@mkt2"] = [{ scope: "user", installPath: inst2 }];
    fs.writeFileSync(path.join(w.claude, "plugins", "installed_plugins.json"), JSON.stringify(inst));
    const st = w.settings();
    st.enabledPlugins["fancy@mkt2"] = true;
    fs.writeFileSync(path.join(w.claude, "settings.json"), JSON.stringify(st));
    const a = await migratePlugin(w.p, w.o, "fancy@mkt");
    const b = await migratePlugin(w.p, w.o, "fancy@mkt2");
    expect(a.items.filter((i) => b.items.includes(i))).toEqual([]);
    await restorePlugin(w.p, w.o, "fancy@mkt");
    expect(fs.existsSync(path.join(w.home, "library", "plugin__fancy-mkt2__beta"))).toBe(true); // the other one is untouched
    fs.mkdirSync(path.join(inst2, "skills", "My_Alpha"), { recursive: true });
    fs.writeFileSync(path.join(inst2, "skills", "My_Alpha", "SKILL.md"), "---\nname: x\ndescription: d\n---\n");
    fs.mkdirSync(path.join(inst2, "skills", "my-alpha"), { recursive: true });
    fs.writeFileSync(path.join(inst2, "skills", "my-alpha", "SKILL.md"), "---\nname: y\ndescription: d\n---\n");
    await restorePlugin(w.p, w.o, "fancy@mkt2");
    await expect(migratePlugin(w.p, w.o, "fancy@mkt2")).rejects.toThrow("told apart");
  });

  test("migrated skills are community items the user has already trusted; restore removes the trust and the live links", async () => {
    const w = world();
    const r = await migratePlugin(w.p, w.o, "fancy@mkt");
    const reg = await loadRegistry(path.join(w.home, "registry", "items"), userItemsDir(w.home));
    expect(reg.items.get(r.items[0]!)!.trust).toBe("community");
    expect((await readControls(w.home)).trusted.sort()).toEqual(r.items.sort());
    const ctx = { home: w.home, claude: w.claude, sessionId: "s1", pid: process.pid };
    expect(await activateSkills([r.items[0]!], ctx)).toHaveLength(1);
    await restorePlugin(w.p, w.o, "fancy@mkt");
    expect((await readControls(w.home)).trusted).toEqual([]);
    expect(fs.readdirSync(path.join(w.claude, "skills")).filter((n) => n.startsWith("lo-"))).toEqual([]);
  });

  test("the skills option copies only those, and the plugin still goes off", async () => {
    const w = world();
    const r = await migratePlugin(w.p, w.o, "fancy@mkt", { skills: ["beta"] });
    expect(r.items).toEqual(["plugin/fancy-mkt/beta"]);
    expect(w.settings().enabledPlugins["fancy@mkt"]).toBe(false);
  });

  test("an invalid settings.json changes nothing", async () => {
    const w = world();
    synced0(w);
    fs.writeFileSync(path.join(w.claude, "settings.json"), "{ not json");
    await expect(migratePlugin(w.p, w.o, "sales@acct")).rejects.toThrow("settings.json");
    expect(fs.readFileSync(path.join(w.claude, "settings.json"), "utf8")).toBe("{ not json");
    expect(fs.existsSync(path.join(w.home, "library"))).toBe(false);
    expect(fs.existsSync(path.join(w.home, "state", "plugins-migrated.json"))).toBe(false);
  });

  test("a plugin that is already switched off is not migrated", async () => {
    const w = world();
    const st = w.settings();
    st.enabledPlugins["fancy@mkt"] = false;
    fs.writeFileSync(path.join(w.claude, "settings.json"), JSON.stringify(st));
    await expect(migratePlugin(w.p, w.o, "fancy@mkt")).rejects.toThrow("not an enabled plugin");
  });

  test("a broken user item is a user warning, not a registry problem", async () => {
    const w = world();
    fs.mkdirSync(userItemsDir(w.home), { recursive: true });
    fs.writeFileSync(path.join(userItemsDir(w.home), "broken.yaml"), "id: [oops\n");
    const reg = await loadRegistry(path.join(w.home, "registry", "items"), userItemsDir(w.home));
    expect(reg.warnings).toEqual([]);
    expect(reg.userWarnings[0]).toContain("user-items/broken.yaml");
  });

  test("bad keys, unknown plugins and plugins never migrated are errors that change nothing", async () => {
    const w = world();
    await expect(migratePlugin(w.p, w.o, "../../x@y")).rejects.toThrow();
    await expect(migratePlugin(w.p, w.o, "nope@mkt")).rejects.toThrow("not an enabled plugin");
    await expect(migratePlugin(w.p, w.o, "gone@mkt")).rejects.toThrow("no skills");
    await expect(restorePlugin(w.p, w.o, "fancy@mkt")).rejects.toThrow("not migrated");
    expect(w.settings().enabledPlugins).toEqual({ "fancy@mkt": true, "gone@mkt": true, "bad key": true });
  });

  test("migrated items survive a reinstall of the shipped registry", async () => {
    const w = world();
    await migratePlugin(w.p, w.o, "fancy@mkt");
    fs.rmSync(path.join(w.home, "registry", "items"), { recursive: true });
    fs.cpSync("registry/items", path.join(w.home, "registry", "items"), { recursive: true });
    expect((await loadRegistry(path.join(w.home, "registry", "items"), userItemsDir(w.home))).items.has("plugin/fancy-mkt/alpha-skill")).toBe(true);
  });
});

describe("DOGFOOD #46: plugins synced from the claude.ai account", () => {
  const synced = (w: ReturnType<typeof world>) => {
    const acct = path.join(w.claude, "plugins", "synced", "acct-1");
    fs.mkdirSync(path.join(acct, "sales", "skills", "call-prep"), { recursive: true });
    fs.writeFileSync(path.join(acct, "sales", "skills", "call-prep", "SKILL.md"), "---\nname: call-prep\ndescription: Prepare for a sales call\n---\nbody\n");
    fs.writeFileSync(path.join(acct, "manifest.json"), JSON.stringify({ plugins: [{ name: "sales", marketplaceName: "knowledge-work-plugins", installationPreference: "available" }, { name: "../evil", marketplaceName: "x" }] }));
  };
  test("listed as synced; migrate copies the skills and switches name@synced off in local settings; restore puts it back", async () => {
    const w = world();
    synced(w);
    const l = (await listPlugins(w.p)).find((x) => x.key === "sales@knowledge-work-plugins")!;
    expect(l).toMatchObject({ synced: true, enabled: true });
    expect(l.skills.map((s) => s.name)).toEqual(["call-prep"]);
    expect((await listPlugins(w.p)).some((x) => x.key.includes("evil"))).toBe(false);
    const before = w.settings();
    const r = await migratePlugin(w.p, w.o, "sales@knowledge-work-plugins");
    expect(r.items).toEqual(["plugin/sales-knowledge-work-plugins/call-prep"]);
    expect(w.settings().enabledPlugins["sales@synced"]).toBe(false);
    expect(fs.existsSync(path.join(w.home, "library", "plugin__sales-knowledge-work-plugins__call-prep", "SKILL.md"))).toBe(true);
    expect(await stillOnAfterMigrate(w.p)).toEqual([]);
    await restorePlugin(w.p, w.o, "sales@knowledge-work-plugins");
    expect(w.settings()).toEqual(before); // the key was absent before, so it is absent again
    expect(fs.existsSync(path.join(w.home, "library", "plugin__sales-knowledge-work-plugins__call-prep"))).toBe(false);
  });
  test("a record written by 0.2.0 (previous \"synced\") still restores without touching settings", async () => {
    const w = world();
    synced(w);
    await migratePlugin(w.p, w.o, "sales@knowledge-work-plugins");
    const rec = path.join(w.home, "state", "plugins-migrated.json");
    const r = JSON.parse(fs.readFileSync(rec, "utf8"));
    r["sales@knowledge-work-plugins"] = { previous: "synced", items: r["sales@knowledge-work-plugins"].items, at: r["sales@knowledge-work-plugins"].at };
    fs.writeFileSync(rec, JSON.stringify(r));
    const before = w.settings();
    expect((await restorePlugin(w.p, w.o, "sales@knowledge-work-plugins")).synced).toBe(true);
    expect(w.settings()).toEqual(before);
  });
  test("DOGFOOD #56: switched off with /plugin (enabledPlugins \"sales@synced\": false) counts as off and is not listed twice", async () => {
    const w = world();
    synced(w);
    await migratePlugin(w.p, w.o, "sales@knowledge-work-plugins");
    fs.writeFileSync(path.join(w.claude, "settings.json"), JSON.stringify({ ...w.settings(), enabledPlugins: { ...w.settings().enabledPlugins, "sales@synced": false } }));
    const l = await listPlugins(w.p);
    expect(l.find((x) => x.key === "sales@knowledge-work-plugins")).toMatchObject({ enabled: false });
    expect(l.some((x) => x.key === "sales@synced")).toBe(false);
    expect(await stillOnAfterMigrate(w.p)).toEqual([]);
  });
  test("DOGFOOD #49: standalone synced skills migrate one at a time and are switched off with skillOverrides", async () => {
    const w = world();
    const acct = path.join(w.claude, "skills", "synced", "acct-1");
    for (const n of ["pptx", "docs"]) {
      fs.mkdirSync(path.join(acct, n), { recursive: true });
      fs.writeFileSync(path.join(acct, n, "SKILL.md"), `---\nname: ${n}\ndescription: The ${n} skill\n---\nbody\n`);
    }
    fs.mkdirSync(path.join(acct, "nofile"));
    fs.writeFileSync(path.join(acct, "manifest.json"), JSON.stringify({ skills: [{ name: "pptx" }, { name: "docs" }, { name: "nofile" }, { name: "../x" }] }));
    const l = (await listPlugins(w.p)).filter((x) => x.key.endsWith("@anthropic-skills")).map((x) => x.key);
    expect(l).toEqual(["pptx@anthropic-skills", "docs@anthropic-skills"]);
    const r = await migratePlugin(w.p, w.o, "pptx@anthropic-skills");
    expect(r.items).toEqual(["plugin/pptx-anthropic-skills/pptx"]);
    expect(fs.existsSync(path.join(w.home, "library", "plugin__pptx-anthropic-skills__pptx", "SKILL.md"))).toBe(true);
    expect(w.settings().skillOverrides).toEqual({ "anthropic-skills:pptx": "off" });
    expect(await stillOnAfterMigrate(w.p)).toEqual([]);
    await restorePlugin(w.p, w.o, "pptx@anthropic-skills");
    expect(w.settings().skillOverrides).toBeUndefined(); // there was none before
  });
});

describe("DOGFOOD #80", () => {
  const synced = (w: ReturnType<typeof world>) => {
    const acct = path.join(w.claude, "plugins", "synced", "acct1");
    fs.mkdirSync(path.join(acct, "sales", "skills", "pitch"), { recursive: true });
    fs.writeFileSync(path.join(acct, "sales", "skills", "pitch", "SKILL.md"), "---\nname: pitch\n---\nv1\n");
    fs.writeFileSync(path.join(acct, "manifest.json"), JSON.stringify({ plugins: [{ name: "sales", marketplaceName: "acct" }] }));
    return acct;
  };
  test("a repeat migration that fails keeps the earlier copies", async () => {
    const w = world();
    const acct = synced(w);
    await migratePlugin(w.p, w.o, "sales@acct");
    const skill = path.join(w.home, "library", "plugin__sales-acct__pitch", "SKILL.md");
    // fail after every skill is copied: the undo record cannot be written
    const rec = path.join(w.home, "state", "plugins-migrated.json");
    fs.rmSync(rec);
    fs.mkdirSync(rec);
    fs.writeFileSync(path.join(w.claude, "settings.json"), JSON.stringify({ enabledPlugins: {} })); // switched on again, so it gets as far as the record
    await expect(migratePlugin(w.p, w.o, "sales@acct")).rejects.toThrow();
    expect(fs.existsSync(skill)).toBe(true);
    expect(fs.existsSync(path.join(userItemsDir(w.home), "plugin__sales-acct__pitch.yaml"))).toBe(true);
  });
  test("a card made for a migrated skill goes when the skill is migrated again or restored", async () => {
    const w = world();
    await migratePlugin(w.p, w.o, "fancy@mkt");
    const card = path.join(w.home, "library", "_cards", "plugin__fancy-mkt__beta");
    fs.mkdirSync(card, { recursive: true });
    await restorePlugin(w.p, w.o, "fancy@mkt");
    expect(fs.existsSync(card)).toBe(false);
    fs.mkdirSync(card, { recursive: true });
    await migratePlugin(w.p, w.o, "fancy@mkt");
    expect(fs.existsSync(card)).toBe(false);
  });
});
