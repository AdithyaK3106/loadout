import { afterEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readControls, selected, setCatalog, setTrust } from "../../../src/core/controls";
import { unmet, type ReqEnv } from "../../../src/core/requirements";
import { loadRegistry } from "../../../src/core/registry/load";
import { libraryCmd } from "../../../src/cli/registry";
import { Gateway } from "../../../src/gateway/handlers";
import { realOs } from "../../../src/platform/paths";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const TDD = "obra/superpowers/test-driven-development";
const TS = "engineering/testing-strategy";

const temp = () => { const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cat-"))); dirs.push(d); return d; };

test("no saved selection means everything; a saved one limits catalog items but never the user's own", async () => {
  const home = temp();
  const reg = await loadRegistry("registry/items");
  const tdd = reg.items.get(TDD)!;
  const mine = { ...tdd, id: "local/user/notes", trust: "community" as const };
  expect(selected(await readControls(home), tdd)).toBe(true);
  await setCatalog(home, [TDD]);
  expect(selected(await readControls(home), tdd)).toBe(false);
  expect(selected(await readControls(home), reg.items.get(TS)!)).toBe(true);
  expect(selected(await readControls(home), mine)).toBe(true);
  await setTrust(home, mine.id, true); // another write keeps the selection
  expect((await readControls(home)).catalogOff).toEqual([TDD]);
  fs.writeFileSync(path.join(home, "state", "controls.json"), "{ nope");
  fs.rmSync(path.join(home, "state", "controls.json.bak"), { force: true });
  expect(selected(await readControls(home), tdd)).toBe(true);
});

test("an unselected item is unmet with the way to add it", async () => {
  const item = (await loadRegistry("registry/items")).items.get(TDD)!;
  const env: ReqEnv = { platform: "linux", project: { git_repo: true, test_runner: "bun" } as ReqEnv["project"], hasBinary: () => true, hasSecret: async () => true, trusted: [], selected: () => false };
  expect(await unmet(item, env)).toBe("not selected: switch it on with loadout ai add");
});

async function gateway() {
  const d = temp();
  const home = path.join(d, "home");
  fs.cpSync("test/fixtures/library", path.join(home, "library"), { recursive: true });
  fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ hook_token: "t".repeat(32) }));
  const o = { ...realOs(), env: { ...process.env, LOADOUT_HOME: home, CLAUDE_CONFIG_DIR: path.join(d, "claude") }, cwd: d };
  const gw = await Gateway.create({ os: o, registryDir: "registry/items", lexiconFile: "registry/lexicon.yaml" });
  return { gw, home, d };
}

test("the gateway offers and activates only selected catalog items", async () => {
  const { gw, home, d } = await gateway();
  const g = gw as unknown as { routable(dir: string): Promise<[string, ...unknown[]][]>; blocked(ids: string[], dir: string): Promise<Map<string, string>> };
  const all = (await g.routable(d)).map((e) => e[0]);
  expect(all).toContain(TDD);
  await setCatalog(home, all.filter((id) => id !== TS));
  expect((await g.routable(d)).map((e) => e[0])).toEqual([TS]);
  expect((await g.blocked([TDD, TS], d)).get(TDD)).toContain("not selected");
  expect((await g.blocked([TDD, TS], d)).has(TS)).toBe(false);
});

test("library sync without ids fetches only selected items", async () => {
  const home = temp();
  await setCatalog(home, [...(await loadRegistry("registry/items")).items.keys()]);
  const lines: string[] = [];
  const spy = spyOn(process.stdout, "write").mockImplementation((s) => (lines.push(String(s)), true));
  try {
    const o = { ...realOs(), env: { ...process.env, LOADOUT_HOME: home, LOADOUT_REGISTRY_DIR: path.resolve("registry/items"), LOADOUT_TARBALL_BASE: "http://127.0.0.1:1" } };
    expect(await libraryCmd(["sync"], o)).toBe(0); // nothing selected: nothing is downloaded, so the dead server is never asked
  } finally { spy.mockRestore(); }
  expect(lines.join("")).not.toContain("fetched");
});
