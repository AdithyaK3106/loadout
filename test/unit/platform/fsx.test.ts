import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { LoadoutError } from "../../../src/platform/errors";
import { type FsxDeps, appendLine, fsxDeps, writeFileAtomic, readJsonWithBak, writeJsonAtomic } from "../../../src/platform/fsx";

const dirs: string[] = [];
function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "fsx-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const tmpLeft = (d: string) => fs.readdirSync(d).filter((n) => n.endsWith(".tmp"));
const readJson = (f: string) => JSON.parse(fs.readFileSync(f, "utf8"));

// failures[i] is the error code for rename call i; calls past the list repeat "forever" or succeed.
function fake(platform: NodeJS.Platform, failures: string[], forever?: string) {
  const sleeps: number[] = [];
  let calls = 0;
  const deps: FsxDeps = {
    ...fsxDeps,
    platform,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    rename: async (from, to) => {
      const code = failures[calls++] ?? forever;
      if (code) throw Object.assign(new Error(code), { code });
      await fsxDeps.rename(from, to);
    },
  };
  return { deps, sleeps, calls: () => calls };
}

describe("writeFileAtomic / writeJsonAtomic", () => {
  test("creates, replaces, leaves no tmp", async () => {
    const d = tmp();
    const f = path.join(d, "a.txt");
    await writeFileAtomic(f, "x");
    expect(fs.readFileSync(f, "utf8")).toBe("x");
    await writeFileAtomic(f, "y");
    expect(fs.readFileSync(f, "utf8")).toBe("y");
    expect(tmpLeft(d)).toEqual([]);
  });

  test.if(process.platform !== "win32")("0600 file stays 0600", async () => {
    const f = path.join(tmp(), "secret.json");
    fs.writeFileSync(f, "{}", { mode: 0o600 });
    await writeFileAtomic(f, "{}");
    expect(fs.statSync(f).mode & 0o777).toBe(0o600);
  });

  test.if(process.platform !== "win32")("newMode applies to a new file only", async () => {
    const f = path.join(tmp(), "n.txt");
    await writeFileAtomic(f, "x", undefined, 0o600);
    expect(fs.statSync(f).mode & 0o777).toBe(0o600);
    fs.chmodSync(f, 0o640);
    await writeFileAtomic(f, "y", undefined, 0o600);
    expect(fs.statSync(f).mode & 0o777).toBe(0o640);
  });

  test.if(process.platform !== "win32")("symlink target updated, link kept", async () => {
    const d = tmp();
    const real = path.join(d, "real.json");
    const link = path.join(d, "link.json");
    fs.writeFileSync(real, "old");
    fs.symlinkSync(real, link);
    await writeFileAtomic(link, "new");
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(real, "utf8")).toBe("new");
    expect(tmpLeft(d)).toEqual([]);
  });

  test("json rotates .bak", async () => {
    const d = tmp();
    const f = path.join(d, "a.json");
    await writeJsonAtomic(f, { v: 1 });
    expect(fs.existsSync(f + ".bak")).toBe(false);
    await writeJsonAtomic(f, { v: 2 });
    expect(readJson(f + ".bak")).toEqual({ v: 1 });
    expect(readJson(f)).toEqual({ v: 2 });
  });

  test.skipIf(process.platform === "win32")("new .bak takes the main file's mode and leaves no tmp", async () => {
    const d = tmp();
    const f = path.join(d, "a.json");
    fs.writeFileSync(f, '{"v":1}', { mode: 0o600 });
    await writeJsonAtomic(f, { v: 2 });
    expect(fs.statSync(f + ".bak").mode & 0o777).toBe(0o600);
    expect(tmpLeft(d)).toEqual([]);
  });

  test("undefined value rejects, main and .bak untouched", async () => {
    const f = path.join(tmp(), "a.json");
    await writeJsonAtomic(f, { v: 1 });
    await expect(writeJsonAtomic(f, undefined)).rejects.toThrow(TypeError);
    expect(readJson(f)).toEqual({ v: 1 });
    expect(fs.existsSync(f + ".bak")).toBe(false);
  });

  test("corrupt main never overwrites good .bak", async () => {
    const d = tmp();
    const f = path.join(d, "a.json");
    fs.writeFileSync(f, "garbage");
    fs.writeFileSync(f + ".bak", '{"v":1}');
    await writeJsonAtomic(f, { v: 3 });
    expect(readJson(f + ".bak")).toEqual({ v: 1 });
    expect(readJson(f)).toEqual({ v: 3 });
  });

  test("win32 EPERM x3 then success", async () => {
    const d = tmp();
    const f = path.join(d, "a.txt");
    const t = fake("win32", ["EPERM", "EPERM", "EPERM"]);
    await writeFileAtomic(f, "x", t.deps);
    expect(t.sleeps).toEqual([10, 20, 40]);
    expect(fs.readFileSync(f, "utf8")).toBe("x");
  });

  test("win32 EBUSY forever: 11 calls, schedule, no tmp", async () => {
    const d = tmp();
    const f = path.join(d, "a.txt");
    const t = fake("win32", [], "EBUSY");
    await expect(writeFileAtomic(f, "x", t.deps)).rejects.toMatchObject({ code: "EBUSY" });
    expect(t.calls()).toBe(11);
    expect(t.sleeps).toEqual([10, 20, 40, 80, 160, 200, 200, 200, 200, 200]);
    expect(tmpLeft(d)).toEqual([]);
  });

  test("win32 EACCES once", async () => {
    const d = tmp();
    const t = fake("win32", ["EACCES"]);
    await writeFileAtomic(path.join(d, "a.txt"), "x", t.deps);
    expect(t.sleeps).toEqual([10]);
  });

  test("win32 ENOENT not retried", async () => {
    const d = tmp();
    const t = fake("win32", ["ENOENT"]);
    await expect(writeFileAtomic(path.join(d, "a.txt"), "x", t.deps)).rejects.toMatchObject({ code: "ENOENT" });
    expect(t.calls()).toBe(1);
    expect(t.sleeps).toEqual([]);
  });

  test("linux EPERM not retried, no tmp", async () => {
    const d = tmp();
    const t = fake("linux", ["EPERM"]);
    await expect(writeFileAtomic(path.join(d, "a.txt"), "x", t.deps)).rejects.toMatchObject({ code: "EPERM" });
    expect(t.calls()).toBe(1);
    expect(t.sleeps).toEqual([]);
    expect(tmpLeft(d)).toEqual([]);
  });

  test("throwing rename keeps previous content", async () => {
    const d = tmp();
    const f = path.join(d, "a.json");
    await writeJsonAtomic(f, { v: 1 });
    const deps: FsxDeps = {
      ...fsxDeps,
      rename: async () => {
        throw new Error("crash");
      },
    };
    await expect(writeJsonAtomic(f, { v: 2 }, deps)).rejects.toThrow("crash");
    expect(readJson(f)).toEqual({ v: 1 });
  });
});

describe("readJsonWithBak", () => {
  const setup = (main?: string, bak?: string) => {
    const f = path.join(tmp(), "a.json");
    if (main !== undefined) fs.writeFileSync(f, main);
    if (bak !== undefined) fs.writeFileSync(f + ".bak", bak);
    return f;
  };
  const good = '{"v":1}';

  test("good main", async () => {
    expect(await readJsonWithBak(setup(good))).toEqual({ value: { v: 1 }, recovered: false });
  });
  test("nothing at all", async () => {
    expect(await readJsonWithBak(setup())).toBeUndefined();
  });
  test.each([
    ["garbage", '{"v":'],
    ["empty", ""],
    ["missing", undefined],
  ])("%s main recovers from bak", async (_n, main) => {
    expect(await readJsonWithBak(setup(main, good))).toEqual({ value: { v: 1 }, recovered: true });
  });
  test("garbage main, no bak -> LO-502", async () => {
    const f = setup("{", undefined);
    const e = await readJsonWithBak(f).catch((x) => x);
    expect(e).toBeInstanceOf(LoadoutError);
    expect(e).toMatchObject({ code: "LO-502", failOpen: true, context: { path: f } });
  });
  test("both garbage -> LO-502", async () => {
    await expect(readJsonWithBak(setup("{", "["))).rejects.toMatchObject({ code: "LO-502" });
  });
  test("folder propagates EISDIR", async () => {
    const f = path.join(tmp(), "dir");
    fs.mkdirSync(f);
    const e = await readJsonWithBak(f).catch((x) => x);
    expect(e).not.toBeInstanceOf(LoadoutError);
    expect(e.code).toBe("EISDIR");
  });
  test("SIGKILL at rename keeps old content", async () => {
    const f = path.join(tmp(), "a.json");
    await writeJsonAtomic(f, { v: 1 });
    const fixture = path.resolve(import.meta.dir, "fixtures/write-interrupted.ts");
    const child = Bun.spawn([process.execPath, fixture, f], { stdout: "ignore", stderr: "ignore" });
    await child.exited;
    expect(fs.existsSync(`${f}.reached`)).toBe(true); // the fixture really reached rename
    if (process.platform === "win32") expect(child.exitCode).not.toBe(0); // no signals on Windows
    else expect(child.signalCode).toBe("SIGKILL");
    expect(await readJsonWithBak(f)).toEqual({ value: { v: 1 }, recovered: false });
    await writeJsonAtomic(f, { v: 3 });
    expect(await readJsonWithBak(f)).toEqual({ value: { v: 3 }, recovered: false });
  });
});


describe("appendLine", () => {
  test("creates the file and appends newline-terminated lines", async () => {
    const f = path.join(tmp(), "log.jsonl");
    await appendLine(f, "a");
    await appendLine(f, "b");
    expect(fs.readFileSync(f, "utf8")).toBe("a\nb\n");
  });
});
