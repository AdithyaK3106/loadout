import { afterEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { installCmd } from "../../../src/cli/registry";
import { pluginDir } from "../../../src/core/agy/paths";
import { type Os, realOs } from "../../../src/platform/paths";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const TDD = "obra/superpowers/test-driven-development";

function world() {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "agyc-")));
  dirs.push(d);
  const home = path.join(d, "home"), gemini = path.join(d, "gemini"), claude = path.join(d, "claude");
  fs.mkdirSync(gemini, { recursive: true });
  fs.cpSync("test/fixtures/library", path.join(home, "library"), { recursive: true });
  const o: Os = { ...realOs(), env: { ...process.env, LOADOUT_HOME: home, LOADOUT_GEMINI_DIR: gemini, CLAUDE_CONFIG_DIR: claude, LOADOUT_REGISTRY_DIR: path.resolve("registry/items") }, cwd: d };
  return { home, claude, os: o };
}
const quiet = () => [spyOn(process.stdout, "write").mockImplementation(() => true), spyOn(process.stderr, "write").mockImplementation(() => true)];
const said = (spy: any) => spy.mock.calls.map((c: unknown[]) => String(c[0])).join("");

test("install, doctor and uninstall for Antigravity leave Claude Code alone", async () => {
  const w = world();
  const [out, errs] = quiet();
  try {
    expect(await installCmd("install", ["--agent", "antigravity"], w.os)).toBe(0);
    expect(fs.existsSync(path.join(pluginDir(w.os), "hooks.json"))).toBe(true);
    expect(await installCmd("uninstall", ["--agent", "antigravity"], w.os)).toBe(0);
    expect(fs.existsSync(pluginDir(w.os))).toBe(false);
    expect(await installCmd("install", ["--agent", "cursor"], w.os)).toBe(2);
    expect(await installCmd("uninstall", ["--agent", "antigravity", "--statusline"], w.os)).toBe(2);
    expect(fs.existsSync(w.claude)).toBe(false);
  } finally {
    out!.mockRestore();
    errs!.mockRestore();
  }
});
