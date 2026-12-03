import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { activateAgents } from "../../../src/core/activators/agents";
import { activateSkills } from "../../../src/core/activators/skills";
import { scanRepo } from "../../../src/core/add/repo";
import { installAgy, pluginDir, uninstallAgy } from "../../../src/core/agy/install";
import { markAsked, readAgyState, writeAgyState } from "../../../src/core/agy/state";
import { type Ask, makeCard } from "../../../src/core/cards/make";
import { descriptionOf, passes, type Card } from "../../../src/core/cards/store";
import { gc, runLine } from "../../../src/core/hooks/session";
import { restorePlugin } from "../../../src/core/plugins/migrate";
import { type Os, realOs } from "../../../src/platform/paths";
import type { RegistryItem } from "../../../src/core/types";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const temp = () => { const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "rvb-"))); dirs.push(d); return d; };

test("B1/B13: a card with no scored rules or missing scores never passes", () => {
  const c = (verified: unknown) => ({ id: "a/b", commit: "", text: "t", made_at: "", verified }) as unknown as Card;
  expect(passes(c({ at: "t", card: { passed: 0, of: 0 }, full: { passed: 0, of: 0 } }))).toBe(false);
  expect(passes(c({ at: "t", card: { passed: 2, of: 2 }, full: { passed: 2, of: 2 } }))).toBe(true);
  expect(passes(c({ at: "t" }))).toBe(false);
  expect(passes(c({ at: "t", card: { passed: 1, of: 1 } }))).toBe(false);
});

test("B1: no usable tasks means no card is saved", async () => {
  const home = temp();
  const item = { id: "a/b", name: "B", summary: "s", source: { commit: "c" } } as unknown as RegistryItem;
  fs.mkdirSync(path.join(home, "library", "a__b"), { recursive: true });
  fs.writeFileSync(path.join(home, "library", "a__b", "SKILL.md"), "---\ndescription: x\n---\nbody");
  const ask = (async (_i: string, schema: any) => ({ value: Object.keys(schema.properties)[0] === "card" ? { card: "C" } : { tasks: [] }, costUsd: 0 })) as Ask;
  const r = await makeCard(home, item, ask);
  expect(r.ok).toBe(false);
  expect(fs.existsSync(path.join(home, "library", "_cards"))).toBe(false);
});

test("B7: description comes from the front matter only; block scalars fall back", () => {
  expect(descriptionOf("---\nname: x\ndescription: \"Hi there\"\n---\nbody\ndescription: nope", "S")).toBe("Hi there");
  expect(descriptionOf("---\ndescription: >\n  long\n---\n", "S")).toBe("S");
  expect(descriptionOf("no front matter\ndescription: nope", "S")).toBe("S");
});

test("B16: ids that could escape or collide are refused by both activators", async () => {
  const home = temp(), claude = path.join(home, "claude");
  const ctx = { home, claude, sessionId: "s1", pid: process.pid };
  const quiet = console.error; console.error = () => {};
  try {
    for (const id of ["a/../b", "..\\x", "a__b/c", "a/_b", "a b"]) {
      expect(await activateSkills([id], ctx), id).toEqual([]);
      expect(await activateAgents([id], ctx), id).toEqual([]);
    }
  } finally { console.error = quiet; }
});

test("B6: a run with an unparseable updated_at is not advertised", () => {
  const r = { run_id: "r1", status: "running", updated_at: "garbage", phases: [] } as any;
  expect(runLine(r)).toBeUndefined();
});

test("B11: gc removes an invalid session file older than 7 days", async () => {
  const home = temp();
  const o: Os = { ...realOs(), env: { ...process.env, LOADOUT_HOME: home, CLAUDE_CONFIG_DIR: path.join(home, "c") } };
  const dir = path.join(home, "state", "sessions");
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, "sess-BAD00000.json");
  fs.writeFileSync(f, "{not json");
  const fresh = path.join(dir, "sess-NEW00000.json");
  fs.writeFileSync(fresh, "{not json");
  const past = new Date(Date.now() - 10 * 86_400_000);
  fs.utimesSync(f, past, past);
  await gc({ os: o });
  expect(fs.existsSync(f)).toBe(false);
  expect(fs.existsSync(fresh)).toBe(true);
});

test("B12: asked entries older than the TTL are dropped on the next write", async () => {
  const home = temp();
  await writeAgyState(home, "/p", { asked: { "old tool": Date.now() - 11 * 60_000 } });
  await markAsked(home, "/p", "srv", "t");
  expect(Object.keys((await readAgyState(home, "/p"))!.asked!)).toEqual(["srv t"]);
});

test("B8: bidi and zero-width characters are stripped from what a repo says about itself", () => {
  const b = (s: string) => new TextEncoder().encode(s);
  const r = scanRepo([{ path: "s/x/SKILL.md", data: b("---\nname: x\ndescription: ab‮cd​ef\n---\nbody"), mode: 0o644 }]);
  expect(JSON.stringify(r)).not.toMatch(/[​-‏‪-‮⁦-⁩]/);
});

function agyWorld() {
  const d = temp();
  const home = path.join(d, "home"), gemini = path.join(d, "gemini");
  fs.mkdirSync(gemini, { recursive: true });
  const o: Os = { ...realOs(), env: { ...process.env, LOADOUT_HOME: home, LOADOUT_GEMINI_DIR: gemini, LOADOUT_REGISTRY_DIR: path.resolve("registry/items"), LOADOUT_LEXICON_FILE: path.resolve("registry/lexicon.yaml") }, cwd: d };
  return { gemini, o };
}

test("B2/B3: reinstall keeps the statusline marker; uninstall survives a broken settings.json", async () => {
  const w = agyWorld();
  const gw = { command: "/x/loadout", args: ["gateway"] };
  await installAgy({ os: w.o, gateway: gw, statusline: true });
  const marker = path.join(pluginDir(w.o), ".loadout");
  expect(fs.readFileSync(marker, "utf8")).toContain("statusline: ");
  await installAgy({ os: w.o, gateway: gw });
  expect(fs.readFileSync(marker, "utf8")).toContain("statusline: ");
  const settings = fs.readdirSync(w.gemini, { recursive: true }).map(String).find((f) => f.endsWith("settings.json"));
  fs.writeFileSync(path.join(w.gemini, settings!), "{ // not json");
  expect(await uninstallAgy({ os: w.o })).toBe(true);
  expect(fs.existsSync(pluginDir(w.o))).toBe(false);
});

test("B4: a tampered undo record cannot point at another file or field", async () => {
  const d = temp();
  const home = path.join(d, "home"), claude = path.join(d, "claude");
  fs.mkdirSync(path.join(home, "state"), { recursive: true });
  const victim = path.join(d, "victim.json");
  fs.writeFileSync(victim, '{"a":1}');
  const rec = { "p@m": { previous: true, items: [], at: "t", switch: { field: "enabledPlugins", key: "k", file: victim } } };
  const stateFile = fs.readdirSync(path.join(home, "state"));
  expect(stateFile).toEqual([]);
  const { stateFile: sf } = await import("../../../src/core/plugins/migrate");
  fs.writeFileSync(sf(home), JSON.stringify(rec));
  await expect(restorePlugin({ home, claude }, realOs(), "p@m")).rejects.toThrow("not one loadout wrote");
  expect(fs.readFileSync(victim, "utf8")).toBe('{"a":1}');
  fs.writeFileSync(sf(home), JSON.stringify({ "p@m": { ...rec["p@m"], switch: { field: "__proto__", key: "k" } } }));
  await expect(restorePlugin({ home, claude }, realOs(), "p@m")).rejects.toThrow("not one loadout wrote");
});
