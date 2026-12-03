import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { type UninstallDeps, uninstallCmd, uninstalledChecks } from "../../../src/cli/uninstall";
import { install } from "../../../src/core/install/install";
import { clean, sandbox } from "../../helpers/ai";
import { fakeClaude } from "../../helpers/fake-claude";

afterEach(clean);

async function installed(env: Record<string, string> = {}) {
  const s = sandbox();
  const os = { ...s.os, homedir: s.d, env: { ...s.os.env, CLAUDECODE: undefined, AI_AGENT: undefined, ...env } };
  const c = fakeClaude();
  await install({ os, run: c.run });
  const settings = () => fs.readFileSync(path.join(s.claude, "settings.json"), "utf8");
  const run = async (args: string[], deps: UninstallDeps = {}) => {
    let out = "";
    const code = await uninstallCmd(args, os, { run: c.run, tty: false, say: (l) => void (out += `${l}\n`), ...deps });
    return { code, out };
  };
  const own = () => {
    fs.mkdirSync(path.join(s.home, "registry", "user-items"), { recursive: true });
    fs.writeFileSync(path.join(s.home, "registry", "user-items", "mine.yaml"), "id: mine\n");
    fs.mkdirSync(path.join(s.home, "library", "mine"), { recursive: true });
    fs.writeFileSync(path.join(s.home, "library", "mine", "SKILL.md"), "my skill");
  };
  return { ...s, os, runner: c.run, settings, run, own };
}
const answers = (...a: string[]) => ({ tty: true, ask: async () => a.shift() ?? "" });

test("no terminal and no data flag: refused, naming both flags, nothing changed; --yes alone is not enough", async () => {
  const s = await installed();
  const before = s.settings();
  for (const args of [[], ["--yes"]]) {
    const r = await s.run(args);
    expect(r.code).toBe(2);
    expect(r.out).toContain("--keep-data");
    expect(r.out).toContain("--purge");
  }
  expect((await s.run(["--keep-data", "--purge", "--yes"])).code).toBe(2);
  expect((await s.run(["--keep-data"])).code).toBe(2); // a plan, but nobody can confirm it
  expect(s.settings()).toBe(before);
});

test("plan then apply: keep-data removes loadout from Claude Code and keeps the data", async () => {
  const s = await installed();
  const r = await s.run(["--keep-data", "--yes"]);
  expect(r.code).toBe(0);
  expect(r.out).toContain("Will remove");
  expect(r.out).toContain("Will keep");
  expect(fs.existsSync(s.home)).toBe(true);
  expect((await uninstalledChecks(s.os, s.runner)).filter((c) => c.status !== "ok")).toEqual([]);
});

test("a terminal asks for the data choice with no default, then to confirm", async () => {
  const s = await installed();
  const before = s.settings();
  expect((await s.run([], answers(""))).code).toBe(2);
  expect((await s.run([], answers("keep", ""))).code).toBe(2);
  expect(s.settings()).toBe(before);
  expect((await s.run([], answers("keep", "y"))).code).toBe(0);
  expect(s.settings()).not.toBe(before);
});

test("under an AI, --yes needs the plan token of that exact plan", async () => {
  const s = await installed({ CLAUDECODE: "1" });
  const before = s.settings();
  expect((await s.run(["--keep-data", "--yes"])).code).toBe(2);
  const plan = await s.run(["--keep-data"]);
  const token = /--plan-token (\w+)/.exec(plan.out)![1]!;
  expect((await s.run(["--purge", "--yes", "--plan-token", token])).code).toBe(2);
  expect(s.settings()).toBe(before);
  const again = /--plan-token (\w+)/.exec((await s.run(["--keep-data"])).out)![1]!;
  expect((await s.run(["--keep-data", "--yes", "--plan-token", again])).code).toBe(0);
});

test("purge with the user's own add-ons needs its own answer; --yes does not give it", async () => {
  const s = await installed();
  s.own();
  const r = await s.run(["--purge", "--yes"]);
  expect(r.code).toBe(2);
  expect(r.out).toContain("--own");
  expect(fs.existsSync(path.join(s.home, "library", "mine", "SKILL.md"))).toBe(true);
});

test("purge, export: own add-ons are copied out, then everything goes", async () => {
  const s = await installed();
  s.own();
  expect((await s.run(["--purge", "--yes", "--own", "export"])).code).toBe(0);
  const out = path.join(s.d, "loadout-own-addons");
  expect(fs.readFileSync(path.join(out, "library", "mine", "SKILL.md"), "utf8")).toBe("my skill");
  expect(fs.existsSync(path.join(out, "registry", "user-items", "mine.yaml"))).toBe(true);
  expect(fs.existsSync(s.home)).toBe(false);
});

test("an export folder that already has files, or sits inside the data folder, stops before anything changes", async () => {
  const s = await installed();
  s.own();
  const before = s.settings();
  const full = path.join(s.d, "full");
  fs.mkdirSync(full);
  fs.writeFileSync(path.join(full, "x"), "x");
  for (const to of [full, path.join(s.home, "out")]) expect((await s.run(["--purge", "--yes", "--own", "export", "--export-to", to])).code).toBe(2);
  expect(s.settings()).toBe(before);
});

test("purge, keep own: the add-ons stay and the disposable state goes", async () => {
  const s = await installed();
  s.own();
  fs.writeFileSync(path.join(s.home, "spend-2026-12.json"), "{}");
  fs.mkdirSync(path.join(s.home, "library", "cached"), { recursive: true });
  expect((await s.run(["--purge", "--yes", "--own", "keep"])).code).toBe(0);
  expect(fs.existsSync(path.join(s.home, "library", "mine", "SKILL.md"))).toBe(true);
  expect(fs.existsSync(path.join(s.home, "registry", "user-items", "mine.yaml"))).toBe(true);
  for (const gone of ["spend-2026-12.json", "state", "library/cached", "registry/items"]) expect(fs.existsSync(path.join(s.home, gone))).toBe(false);
});

test("the installer's PATH lines for this binary go; other lines stay", async () => {
  const s = await installed();
  const bin = path.join(s.d, "bin");
  const rc = path.join(s.d, ".profile");
  const other = `\n# added by the loadout installer\nexport PATH="/somewhere/else:$PATH"\n`;
  fs.writeFileSync(rc, `A=1\n\n# added by the loadout installer\nexport PATH="${bin}:$PATH"\nB=2\n${other}`);
  await s.run(["--keep-data", "--yes"], { exe: path.join(bin, "loadout") });
  expect(fs.readFileSync(rc, "utf8")).toBe(`A=1\nB=2\n${other}`);
});

test("doctor --uninstalled fails while loadout is still there", async () => {
  const s = await installed();
  expect((await uninstalledChecks(s.os, s.runner)).filter((c) => c.status === "fail").map((c) => c.name)).toContain("hooks");
});

test.skipIf(process.platform === "win32")("a symlinked folder inside the data folder is never emptied by a purge", async () => {
  const s = await installed();
  s.own();
  const outside = path.join(s.d, "outside");
  fs.renameSync(path.join(s.home, "library"), outside);
  fs.writeFileSync(path.join(outside, "precious"), "x");
  fs.symlinkSync(outside, path.join(s.home, "library"));
  expect((await s.run(["--purge", "--yes", "--own", "keep"])).code).toBe(0);
  expect(fs.readFileSync(path.join(outside, "precious"), "utf8")).toBe("x");
});

test.skipIf(process.platform === "win32")("a symlinked shell profile stays a link", async () => {
  const s = await installed();
  const bin = path.join(s.d, "bin");
  const real = path.join(s.d, "dotfiles-profile");
  fs.writeFileSync(real, `\n# added by the loadout installer\nexport PATH="${bin}:$PATH"\n`);
  fs.symlinkSync(real, path.join(s.d, ".profile"));
  await s.run(["--keep-data", "--yes"], { exe: path.join(bin, "loadout") });
  expect(fs.lstatSync(path.join(s.d, ".profile")).isSymbolicLink()).toBe(true);
  expect(fs.readFileSync(real, "utf8")).toBe("");
});
