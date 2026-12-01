import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { collect, render } from "../../../scripts/gen-embedded";
import { EMBEDDED } from "../../../src/core/install/embedded.generated";
import { assetSource, ensureAssets } from "../../../src/core/install/install";
import { realOs } from "../../../src/platform/paths";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "emb-")); dirs.push(d); return d; };

test("the committed embedded assets match the repo (run: bun run embed)", async () => {
  expect(render(await collect())).toBe(render(EMBEDDED));
  expect(Object.keys(EMBEDDED)).toContain("assets/agents/loadout-scout.md");
  expect(Object.keys(EMBEDDED).filter((k) => k.startsWith("registry/items/")).length).toBeGreaterThan(10);
});

test("without a repo or LOADOUT_ASSETS the embedded copy is written under <home>/assets/<hash>", async () => {
  const home = tmp();
  const o = { ...realOs(), env: { ...process.env, LOADOUT_ASSETS: "" } };
  fs.mkdirSync(path.join(home, "assets", "oldhash"), { recursive: true });
  const dir = await ensureAssets(o, home, path.join(home, "no-such-repo"));
  expect(fs.existsSync(path.join(home, "assets", "oldhash"))).toBe(false); // stale copies are removed
  expect(dir.startsWith(path.join(home, "assets"))).toBe(true);
  expect(fs.readFileSync(path.join(dir, "assets", "agents", "loadout-scout.md"), "utf8")).toBe(fs.readFileSync("assets/agents/loadout-scout.md", "utf8"));
  expect(fs.readdirSync(path.join(dir, "registry", "items")).length).toBe(fs.readdirSync("registry/items").length);
  expect(await ensureAssets(o, home, path.join(home, "no-such-repo"))).toBe(dir); // same content, same folder
});

test("LOADOUT_ASSETS and a real repo take precedence", async () => {
  const home = tmp();
  expect(await ensureAssets({ ...realOs(), env: { ...process.env, LOADOUT_ASSETS: "/x/y" } }, home)).toBe("/x/y");
  const repo = await ensureAssets({ ...realOs(), env: { ...process.env, LOADOUT_ASSETS: "" } }, home);
  expect(fs.existsSync(path.join(repo, "registry", "items"))).toBe(true);
  expect(repo.includes(path.join(home, "assets"))).toBe(false);
});

test("a compiled binary never trusts a repo folder it happens to sit near; dry-run honours LOADOUT_ASSETS", () => {
  const o = (a = "") => ({ ...realOs(), env: { ...process.env, LOADOUT_ASSETS: a } });
  expect(assetSource(o(), ".", true)).toBe("<embedded>");
  expect(assetSource(o(), ".", false)).toBe(".");
  expect(assetSource(o("/custom"), ".", true)).toBe("/custom");
});
