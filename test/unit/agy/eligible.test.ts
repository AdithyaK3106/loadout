import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { eligible } from "../../../src/core/agy/eligible";
import { emptyControls } from "../../../src/core/controls";
import { realOs } from "../../../src/platform/paths";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
function setup() {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "elig-")));
  dirs.push(d);
  const proj = path.join(d, "proj");
  fs.mkdirSync(proj);
  const o = { ...realOs(), env: { ...process.env, LOADOUT_HOME: path.join(d, "home"), CLAUDE_CONFIG_DIR: path.join(d, "claude") }, cwd: proj };
  return { o, proj };
}
const ctl = (agyOff?: string[]) => ({ ...emptyControls(), ...(agyOff ? { agyOff } : {}) });

test("on a fresh home only inline modes are offered: no skill content is on disk, and servers are not ticked yet", async () => {
  const { o, proj } = setup();
  const r = await eligible(o, proj, ctl(), async () => true);
  expect(r.reg.items.size).toBeGreaterThan(0);
  expect([...r.ids].map((id) => r.reg.items.get(id)!.type).filter((t) => t !== "mode")).toEqual([]);
  expect(r.info).toBeTruthy();
});

test("ticking servers offers those whose secrets exist, and only those; a missing secret removes them", async () => {
  const { o, proj } = setup();
  const withSecrets = await eligible(o, proj, ctl([]), async () => true);
  const without = await eligible(o, proj, ctl([]), async () => false);
  const mcps = (r: typeof withSecrets) => [...r.ids].filter((id) => r.reg.items.get(id)!.type === "mcp");
  expect(mcps(withSecrets).length).toBeGreaterThanOrEqual(mcps(without).length);
  for (const id of without.ids) expect(withSecrets.ids.has(id)).toBe(true);
  for (const id of mcps(without)) expect(JSON.stringify(without.reg.items.get(id)!.activation)).not.toMatch(/"secrets":\[".+"\]/);
});

test("an item the user unticked for Antigravity is never offered", async () => {
  const { o, proj } = setup();
  const all = await eligible(o, proj, ctl([]), async () => true);
  const first = [...all.ids][0];
  if (!first) return; // nothing eligible on this machine (no node/uvx on PATH)
  const off = await eligible(o, proj, ctl([first]), async () => true);
  expect(off.ids.has(first)).toBe(false);
});
