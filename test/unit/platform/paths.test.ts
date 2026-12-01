import { describe, expect, test } from "bun:test";
import { type Os, resolvePaths, samePath } from "../../../src/platform/paths";

const lin = (env: Os["env"] = {}): Os => ({ platform: "linux", env, homedir: "/home/u", cwd: "/w" });
const mac = (env: Os["env"] = {}): Os => ({ platform: "darwin", env, homedir: "/Users/u", cwd: "/w" });
const win = (env: Os["env"] = {}): Os => ({ platform: "win32", env, homedir: "Z:\\wrong", cwd: "C:\\work" });
const J = "C:\\Users\\Jane Doe";

describe("resolvePaths", () => {
  test("linux defaults", () => {
    expect(resolvePaths(lin())).toEqual({
      home: "/home/u/.local/share/loadout",
      config: "/home/u/.config/loadout",
      claude: "/home/u/.claude",
      project: "/w",
      bin: "/home/u/.local/bin/loadout",
    });
  });
  test("linux XDG overrides", () => {
    const r = resolvePaths(lin({ XDG_DATA_HOME: "/x/data", XDG_CONFIG_HOME: "/x/cfg" }));
    expect(r.home).toBe("/x/data/loadout");
    expect(r.config).toBe("/x/cfg/loadout");
  });
  test("empty XDG counts as unset", () => {
    expect(resolvePaths(lin({ XDG_DATA_HOME: "" })).home).toBe("/home/u/.local/share/loadout");
  });
  test("relative XDG and APPDATA are ignored", () => {
    const r = resolvePaths(lin({ XDG_DATA_HOME: "data", XDG_CONFIG_HOME: "./cfg" }));
    expect(r.home).toBe("/home/u/.local/share/loadout");
    expect(r.config).toBe("/home/u/.config/loadout");
    const w = resolvePaths(win({ USERPROFILE: J, LOCALAPPDATA: "rel", APPDATA: "rel2" }));
    expect(w.home).toBe(`${J}\\AppData\\Local\\loadout`);
    expect(w.config).toBe(`${J}\\AppData\\Roaming\\loadout`);
  });
  test("darwin", () => {
    const r = resolvePaths(mac());
    expect(r.home).toBe("/Users/u/Library/Application Support/loadout");
    expect(r.config).toBe("/Users/u/Library/Application Support/loadout/config");
    expect(r.bin).toBe("/Users/u/.local/bin/loadout");
    expect(r.claude).toBe("/Users/u/.claude");
  });
  test("win32 with spaces in USERPROFILE", () => {
    const r = resolvePaths(
      win({ USERPROFILE: J, LOCALAPPDATA: `${J}\\AppData\\Local`, APPDATA: `${J}\\AppData\\Roaming` }),
    );
    expect(r).toEqual({
      home: `${J}\\AppData\\Local\\loadout`,
      config: `${J}\\AppData\\Roaming\\loadout`,
      bin: `${J}\\AppData\\Local\\Programs\\loadout\\loadout.exe`,
      claude: `${J}\\.claude`,
      project: "C:\\work",
    });
  });
  test("win32 USERPROFILE only", () => {
    const r = resolvePaths(win({ USERPROFILE: J }));
    expect(r.home).toBe(`${J}\\AppData\\Local\\loadout`);
    expect(r.config).toBe(`${J}\\AppData\\Roaming\\loadout`);
  });
  test("win32 without USERPROFILE uses homedir", () => {
    expect(resolvePaths(win()).claude).toBe("Z:\\wrong\\.claude");
  });
  test("LOADOUT_HOME on posix", () => {
    for (const o of [lin, mac]) {
      const r = resolvePaths(o({ LOADOUT_HOME: "/lo" }));
      expect(r.home).toBe("/lo");
      expect(r.config).toBe("/lo/config");
    }
    expect(resolvePaths(lin({ LOADOUT_HOME: "/lo" })).bin).toBe("/home/u/.local/bin/loadout");
  });
  test("LOADOUT_HOME on win32", () => {
    const r = resolvePaths(win({ LOADOUT_HOME: "D:\\lo", USERPROFILE: J }));
    expect(r.home).toBe("D:\\lo");
    expect(r.config).toBe("D:\\lo\\config");
    expect(r.claude).toBe(`${J}\\.claude`);
  });
  test("relative LOADOUT_HOME and CLAUDE_* are ignored", () => {
    const r = resolvePaths(lin({ LOADOUT_HOME: "rel", CLAUDE_CONFIG_DIR: "c", CLAUDE_PROJECT_DIR: "p" }));
    expect(r.home).not.toContain("rel");
    expect(r.claude).toBe(resolvePaths(lin()).claude);
    expect(r.project).toBe("/w");
  });
  test("CLAUDE_* overrides", () => {
    const r = resolvePaths(lin({ CLAUDE_CONFIG_DIR: "/c", CLAUDE_PROJECT_DIR: "/p" }));
    expect(r.claude).toBe("/c");
    expect(r.project).toBe("/p");
  });
});

describe("samePath", () => {
  test("win32 case-insensitive", () => {
    expect(samePath("C:\\Users\\Me\\X", "c:\\users\\me\\x\\", win())).toBe(true);
    expect(samePath("C:\\Program Files\\x", "c:\\program files\\X", win())).toBe(true);
  });
  test("darwin case-insensitive", () => {
    expect(samePath("/Users/Me", "/users/me", mac())).toBe(true);
  });
  test("linux case-sensitive, normalizes", () => {
    expect(samePath("/a/B", "/a/b", lin())).toBe(false);
    expect(samePath("/a/b/../c", "/a/c", lin())).toBe(true);
  });
});
