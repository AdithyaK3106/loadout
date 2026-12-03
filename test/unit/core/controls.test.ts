import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isOff, pinsFor, readControls, setOff, setPin, setTrust } from "../../../src/core/controls";
import { unmet, type ReqEnv } from "../../../src/core/requirements";
import { RegistryItemSchema } from "../../../src/core/types";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const home = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "ctl-")); dirs.push(d); return d; };

describe("controls", () => {
  test("defaults, off global and per project, pins, trust round-trip", async () => {
    const h = home();
    expect(isOff(await readControls(h), "/p")).toBe(false);
    await setOff(h, "/p", true);
    expect(isOff(await readControls(h), "/p")).toBe(true);
    expect(isOff(await readControls(h), "/q")).toBe(false);
    await setOff(h, "/p", false);
    await setOff(h, null, true);
    expect(isOff(await readControls(h), "/q")).toBe(true);
    await setPin(h, "ponytail", null, true);
    await setPin(h, "caveman", "/p", true);
    await setPin(h, "caveman", "/p", true); // twice does not double
    const c = await readControls(h);
    expect(pinsFor(c, "/p")).toEqual(["ponytail", "caveman"]);
    expect(pinsFor(c, "/q")).toEqual(["ponytail"]);
    await setPin(h, "caveman", "/p", false);
    expect(pinsFor(await readControls(h), "/p")).toEqual(["ponytail"]);
    await setTrust(h, "x/y", true);
    expect((await readControls(h)).trusted).toEqual(["x/y"]);
    await setTrust(h, "x/y", false);
    expect((await readControls(h)).trusted).toEqual([]);
  });
  test("a corrupt or odd file means no controls", async () => {
    const h = home();
    fs.mkdirSync(path.join(h, "state"), { recursive: true });
    fs.writeFileSync(path.join(h, "state", "controls.json"), "{nope");
    expect(isOff(await readControls(h), "/p")).toBe(false);
    fs.writeFileSync(path.join(h, "state", "controls.json"), JSON.stringify({ off: 5, pins: { projects: { "/p": "x" } }, trusted: [1, "a"] }));
    const c = await readControls(h);
    expect(c.trusted).toEqual(["a"]);
    expect(pinsFor(c, "/p")).toEqual([]);
  });
});

describe("requirements", () => {
  const item = (o: Record<string, unknown> = {}) => RegistryItemSchema.parse({ id: "a/b", type: "skill", name: "n", summary: "s", trust: "vetted", tier: "dormant", activation: {}, ...o });
  const env = (o: Partial<ReqEnv> = {}): ReqEnv => ({ platform: "linux", project: { git_repo: true, stack: [], test_cmds: [], build_cmds: [], test_runner: "pytest" }, hasBinary: () => true, hasSecret: async () => true, trusted: [], ...o });
  test("met requirements and no requirements", async () => {
    expect(await unmet(item(), env())).toBeUndefined();
    expect(await unmet(item({ requires: { binaries: ["npx"], secrets: ["KEY_X"], git_repo: true, test_runner: true } }), env())).toBeUndefined();
  });
  test("each unmet requirement gives a hint, never a value", async () => {
    expect(await unmet(item({ platforms: ["win32"] }), env())).toContain("not supported on linux");
    expect(await unmet(item({ requires: { binaries: ["uvx"] } }), env({ hasBinary: () => false }))).toContain('needs "uvx"');
    expect(await unmet(item({ requires: { git_repo: true } }), env({ project: { git_repo: false, stack: [], test_cmds: [], build_cmds: [] } }))).toContain("git repository");
    expect(await unmet(item({ requires: { test_runner: true } }), env({ project: { git_repo: true, stack: [], test_cmds: [], build_cmds: [] } }))).toContain("test runner");
    expect(await unmet(item({ requires: { secrets: ["FIRECRAWL_API_KEY"] } }), env({ hasSecret: async () => false }))).toContain("FIRECRAWL_API_KEY");
  });
  test("community items need trust", async () => {
    const c = item({ trust: "community" });
    expect(await unmet(c, env())).toContain('loadout ai add --from');
    expect(await unmet(c, env({ trusted: ["a/b"] }))).toBeUndefined();
  });
  test("bad requires entries are rejected by the schema", () => {
    expect(() => item({ requires: { binaries: ["a b; rm"] } })).toThrow();
    expect(() => item({ requires: { secrets: ["lower"] } })).toThrow();
  });
});

describe("review fixes", () => {
  test("a corrupt controls file is never overwritten; a project off covers subfolders", async () => {
    const h = home();
    fs.mkdirSync(path.join(h, "state"), { recursive: true });
    fs.writeFileSync(path.join(h, "state", "controls.json"), "{nope");
    await expect(setPin(h, "x", null, true)).rejects.toThrow();
    expect(fs.readFileSync(path.join(h, "state", "controls.json"), "utf8")).toBe("{nope");
    const h2 = home();
    await setOff(h2, "/work/app", true);
    expect(isOff(await readControls(h2), "/work/app/src/deep")).toBe(true);
    expect(isOff(await readControls(h2), "/work/other")).toBe(false);
    expect(isOff(await readControls(h2), "/work/app2")).toBe(false);
  });
});

test("A5: a project folder named ..foo inside an off project is still off", () => {
  const c = { off: { global: false, projects: ["/p"] }, pins: { global: [], projects: {} }, trusted: [] };
  expect(isOff(c, "/p/..foo")).toBe(true);
  expect(isOff(c, "/q")).toBe(false);
});
