import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { LoadoutError } from "../../../src/platform/errors";
import { realOs } from "../../../src/platform/paths";
import { fileBackend } from "../../../src/platform/secrets/file";
import { type RunOpts, type RunResult, type SecretsDeps, secretsDeps } from "../../../src/platform/secrets/index";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

type Call = { cmd: string; args: string[]; opts: RunOpts };
function setup(over: Partial<SecretsDeps> = {}, env: Record<string, string> = {}, preHome?: number) {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "secrets-file-")));
  dirs.push(d);
  const home = path.join(d, "home");
  if (preHome !== undefined) fs.mkdirSync(home, { mode: preHome }), fs.chmodSync(home, preHome);
  const calls: Call[] = [];
  const o = { ...realOs(), env: { ...realOs().env, LOADOUT_HOME: home, ...env } as Record<string, string> };
  const deps: SecretsDeps = { ...secretsDeps, platform: process.platform, os: o, ...over };
  return { home, file: path.join(home, "secrets.env"), calls, deps, o };
}
const spy = (calls: Call[], code = 0) => async (cmd: string, args: string[], opts: RunOpts): Promise<RunResult> => {
  calls.push({ cmd, args, opts });
  return { code, stdout: "", stderr: "" };
};
const code = (p: Promise<unknown>) => p.then(() => "ok", (e) => (e instanceof LoadoutError ? e.code : String(e)));
const posix = test.if(process.platform !== "win32");

describe("file round-trip", () => {
  test("values round-trip, delete works", async () => {
    const t = setup();
    const b = fileBackend(t.deps);
    expect(await b.get("A")).toBeUndefined();
    for (const v of ["v1", "", "x=y", "line1\nline2", 'q"uote', "ünï", "v2"]) {
      await b.set("A", v);
      expect(await b.get("A")).toBe(v);
    }
    await b.delete("A");
    expect(await b.get("A")).toBeUndefined();
    await b.delete("A");
  });
  test("file lock: concurrent sets both survive", async () => {
    const t = setup();
    const b = fileBackend(t.deps);
    await Promise.all([b.set("A", "1"), b.set("B", "2")]);
    expect([await b.get("A"), await b.get("B")]).toEqual(["1", "2"]);
  });
});

describe("file format", () => {
  test("sorted KEY=<JSON> lines", async () => {
    const t = setup();
    const b = fileBackend(t.deps);
    await b.set("B", "b\n1");
    await b.set("A", "a=");
    expect(fs.readFileSync(t.file, "utf8")).toBe(`# loadout secrets.env\nA=${JSON.stringify("a=")}\nB=${JSON.stringify("b\n1")}\n`);
  });
});

describe("file modes", () => {
  posix("0600 file, 0700 home even if pre-existing 0755", async () => {
    const t = setup({}, {}, 0o755);
    const b = fileBackend(t.deps);
    await b.set("A", "x");
    expect(fs.statSync(t.file).mode & 0o777).toBe(0o600);
    expect(fs.statSync(t.home).mode & 0o777).toBe(0o700);
  });
  posix("loose mode is tightened on get", async () => {
    const t = setup();
    const b = fileBackend(t.deps);
    await b.set("A", "x");
    fs.chmodSync(t.file, 0o644);
    await b.get("A");
    expect(fs.statSync(t.file).mode & 0o777).toBe(0o600);
  });
});

describe("file .bak", () => {
  test("bak holds previous text; garbage main recovers from bak", async () => {
    const t = setup();
    const b = fileBackend(t.deps);
    await b.set("A", "one");
    const first = fs.readFileSync(t.file, "utf8");
    await b.set("B", "two");
    expect(fs.readFileSync(t.file + ".bak", "utf8")).toBe(first);
    fs.writeFileSync(t.file, "garbage");
    expect(await b.get("A")).toBe("one");
  });
  test("both garbage => LO-502 without the value", async () => {
    const t = setup();
    const b = fileBackend(t.deps);
    await b.set("A", "topsecret-val");
    await b.set("A", "topsecret-val2");
    fs.writeFileSync(t.file, "garbage");
    fs.writeFileSync(t.file + ".bak", "garbage");
    const e = await b.get("A").catch((x) => x);
    expect(e).toBeInstanceOf(LoadoutError);
    expect(e.code).toBe("LO-502");
    expect(JSON.stringify([e.message, e.context])).not.toContain("topsecret");
  });
});

describe("file truncation (CR-01)", () => {
  async function withBak() {
    const t = setup();
    const b = fileBackend(t.deps);
    await b.set("A", "one");
    await b.set("B", "two");
    fs.copyFileSync(t.file, t.file + ".bak"); // .bak holds {A,B}
    return { t, b, good: fs.readFileSync(t.file + ".bak", "utf8") };
  }
  test("zero-byte main reads from .bak; set/delete leave .bak untouched", async () => {
    const { t, b, good } = await withBak();
    fs.writeFileSync(t.file, "");
    expect(await b.get("A")).toBe("one");
    await b.set("C", "three");
    expect(fs.readFileSync(t.file + ".bak", "utf8")).toBe(good);
    expect([await b.get("A"), await b.get("B"), await b.get("C")]).toEqual(["one", "two", "three"]);
    fs.writeFileSync(t.file, "");
    await b.delete("A");
    expect(fs.readFileSync(t.file + ".bak", "utf8")).toBe(good);
    expect([await b.get("A"), await b.get("B")]).toEqual([undefined, "two"]);
  });
  test("missing main reads from .bak; set leaves .bak untouched", async () => {
    const { t, b, good } = await withBak();
    fs.rmSync(t.file);
    expect(await b.get("B")).toBe("two");
    await b.set("C", "three");
    expect(fs.readFileSync(t.file + ".bak", "utf8")).toBe(good);
    expect([await b.get("A"), await b.get("C")]).toEqual(["one", "three"]);
  });
  test("deleting the last key stays deleted (empty store is not a truncation)", async () => {
    const t = setup();
    const b = fileBackend(t.deps);
    await b.set("A", "one");
    await b.delete("A");
    expect(await b.get("A")).toBeUndefined();
    expect(fs.statSync(t.file).size).toBeGreaterThan(0);
  });
  posix("a new secrets.env is created 0600", async () => {
    const t = setup();
    await fileBackend(t.deps).set("A", "x");
    expect(fs.statSync(t.file).mode & 0o777).toBe(0o600);
  });
});

describe("symlinks (WR-04)", () => {
  posix.each([["file", false], ["file", true], ["bak", false], ["bak", true], ["home", false], ["home", true]] as const)("%s link, dangling=%p: set => LO-505, target untouched", async (which, dangling) => {
    const t = setup();
    const target = path.join(path.dirname(t.home), "target");
    if (!dangling && which === "home") fs.mkdirSync(target, { mode: 0o755 });
    if (!dangling && which !== "home") fs.writeFileSync(target, "# loadout secrets.env\n", { mode: 0o644 });
    if (which !== "home") fs.mkdirSync(t.home, { mode: 0o700 });
    fs.symlinkSync(target, which === "file" ? t.file : which === "bak" ? t.file + ".bak" : t.home);
    expect(await code(fileBackend(t.deps).set("A", "x"))).toBe("LO-505");
    if (dangling) expect(fs.existsSync(target)).toBe(false);
    else if (which === "home") expect(fs.readdirSync(target)).toEqual([]);
    else expect(fs.readFileSync(target, "utf8")).toBe("# loadout secrets.env\n");
    if (!dangling) expect(fs.statSync(target).mode & 0o777).toBe(which === "home" ? 0o755 : 0o644);
  });
});

describe("icacls", () => {
  const win = (calls: Call[], env: Record<string, string>, c = 0) => setup({ platform: "win32", run: spy(calls, c) }, env);
  test("grant after write and before read, bak too", async () => {
    const calls: Call[] = [];
    const t = win(calls, { USERDOMAIN: "PC", USERNAME: "alice" });
    const b = fileBackend(t.deps);
    await b.set("A", "1");
    await b.set("A", "2");
    const want = (p: string) => ["C:\\Windows\\System32\\icacls.exe", [p, "/inheritance:r", "/grant:r", "PC\\alice:F"]];
    const got = calls.map((c) => [c.cmd, c.args]);
    expect(got).toContainEqual(want(t.file));
    expect(got).toContainEqual(want(t.file + ".bak"));
    calls.length = 0;
    await b.get("A");
    expect(calls.map((c) => [c.cmd, c.args])).toEqual([want(t.file)]); // one icacls per get
  });
  test("home gets an inheritable owner-only ACL before the first write (WR-03)", async () => {
    const calls: Call[] = [];
    const t = win(calls, { USERDOMAIN: "PC", USERNAME: "alice" });
    let secretsExisted: boolean | undefined;
    const run = t.deps.run;
    t.deps.run = async (c, a, o) => {
      secretsExisted ??= fs.existsSync(t.file);
      return run(c, a, o);
    };
    await fileBackend(t.deps).set("A", "1");
    expect(calls[0].args).toEqual([t.home, "/inheritance:r", "/grant:r", "PC\\alice:(OI)(CI)F"]);
    expect(secretsExisted).toBe(false);
  });
  test("username only, case-insensitive", async () => {
    const calls: Call[] = [];
    const t = setup({ platform: "win32", run: spy(calls) });
    delete t.o.env.USERNAME;
    delete t.o.env.USERDOMAIN;
    t.o.env.username = "bob";
    await fileBackend(t.deps).set("A", "1");
    expect(calls.map((c) => c.args[3])).toContain("bob:F");
  });
  test("no user => LO-505, nothing written", async () => {
    const calls: Call[] = [];
    const t = setup({ platform: "win32", run: spy(calls) });
    for (const k of Object.keys(t.o.env)) if (/^(USERNAME|USERDOMAIN)$/i.test(k)) delete t.o.env[k];
    expect(await code(fileBackend(t.deps).set("A", "1"))).toBe("LO-505");
    expect(fs.existsSync(t.file)).toBe(false);
  });
  test("non-zero exit => LO-505", async () => {
    const calls: Call[] = [];
    const t = win(calls, { USERNAME: "alice" }, 5);
    expect(await code(fileBackend(t.deps).set("A", "1"))).toBe("LO-505");
  });
  test("never in argv", async () => {
    const calls: Call[] = [];
    const t = win(calls, { USERNAME: "alice" });
    const v = `lo-test-secret-${Math.random()}\nl2="q"`;
    await fileBackend(t.deps).set("A", v);
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) {
      const blob = JSON.stringify([c.args, c.opts.env ?? {}, c.opts.input]);
      for (const part of [v, ...v.split("\n")]) expect(blob).not.toContain(JSON.stringify(part).slice(1, -1));
      expect(c.opts.input).toBe("");
    }
  });
});
