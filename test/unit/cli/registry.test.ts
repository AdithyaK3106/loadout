import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { registryCmd } from "../../../src/cli/registry";
import { realOs } from "../../../src/platform/paths";

const dirs: string[] = [];
let o: ReturnType<typeof spyOn>;
let e: ReturnType<typeof spyOn>;
let lines: string[];
beforeEach(() => {
  lines = [];
  o = spyOn(process.stdout, "write").mockImplementation(((s: string) => (lines.push(String(s)), true)) as never);
  e = spyOn(process.stderr, "write").mockImplementation(((s: string) => (lines.push(String(s)), true)) as never);
});
afterEach(() => {
  o.mockRestore();
  e.mockRestore();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
function env(items = "registry/items") {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cli-"));
  dirs.push(home);
  fs.cpSync("test/fixtures/library", path.join(home, "library"), { recursive: true });
  return { home, os: { ...realOs(), env: { ...process.env, LOADOUT_HOME: home, LOADOUT_REGISTRY_DIR: path.resolve(items) } } };
}

test("build writes lock and index; validate and list work", async () => {
  const t = env();
  expect(await registryCmd(["build"], t.os)).toBe(0);
  const lock = JSON.parse(fs.readFileSync(path.join(t.home, "registry", "registry.lock.json"), "utf8"));
  expect(lock.items["ponytail"].sha256).toMatch(/^[0-9a-f]{64}$/);
  expect(JSON.parse(fs.readFileSync(path.join(t.home, "registry", "index.json"), "utf8")).length).toBeGreaterThan(5);
  expect(await registryCmd(["validate"], t.os)).toBe(0);
  expect(lines.join("")).toContain("ok: 19 items");
  lines.length = 0;
  expect(await registryCmd(["list", "--type", "mode"], t.os)).toBe(0);
  expect(lines.join("").trim().split("\n").map((l) => l.split("\t")[0]).sort()).toEqual(["caveman", "ponytail"]);
});

test("a registry with warnings fails validate and build writes nothing", async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "bad-"));
  dirs.push(d);
  fs.writeFileSync(path.join(d, "bad.yaml"), "id: x\ntype: nope\n");
  const t = env(d);
  expect(await registryCmd(["validate"], t.os)).toBe(2);
  expect(await registryCmd(["build"], t.os)).toBe(2);
  expect(fs.existsSync(path.join(t.home, "registry"))).toBe(false);
});

test("bad usage exits 2", async () => {
  const t = env();
  for (const a of [[], ["nope"], ["list", "--type"], ["list", "x"]]) expect(await registryCmd(a, t.os)).toBe(2);
});

test("build warns about items with no library content", async () => {
  const t = env();
  fs.rmSync(path.join(t.home, "library", "ponytail.md"));
  fs.rmSync(path.join(t.home, "library", "anthropics__code-reviewer.md"));
  expect(await registryCmd(["build"], t.os)).toBe(0);
  expect(lines.join("")).toContain("registry: anthropics/code-reviewer has no library content yet");
  expect(lines.join("")).not.toContain("registry: ponytail"); // its inline text needs no file
});

import { libraryCmd } from "../../../src/cli/registry";
import { makeTarGz } from "../library/helpers";

test("library sync and verify through the CLI against a local server", async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "libcli-"));
  dirs.push(d);
  const home = path.join(d, "home");
  const items = path.join(d, "items");
  fs.mkdirSync(items);
  // Pin: hash of the item as laid out on disk.
  const pinDir = path.join(d, "pin");
  fs.mkdirSync(pinDir);
  fs.writeFileSync(path.join(pinDir, "SKILL.md"), "# hello");
  const { hashSource } = await import("../../../src/core/registry/lock");
  const sha = await hashSource(pinDir);
  fs.writeFileSync(path.join(items, "a.yaml"), `id: o/hello\ntype: skill\nname: H\nsummary: s\ntrust: vetted\ntier: dormant\nactivation: {}\nsource: { repo: o/r, commit: ${"b".repeat(40)}, path: skills/hello, license: MIT, sha256: ${sha} }\n`);
  const tar = makeTarGz([{ name: "r-b/skills/hello/SKILL.md", body: "# hello" }]);
  const srv = Bun.serve({ port: 0, fetch: () => new Response(tar as unknown as BodyInit) });
  try {
    const t = { ...realOs(), env: { ...process.env, LOADOUT_HOME: home, LOADOUT_REGISTRY_DIR: items, LOADOUT_TARBALL_BASE: `http://127.0.0.1:${srv.port}` } };
    expect(await libraryCmd(["verify"], t)).toBe(3);
    expect(lines.join("")).toContain("missing\to/hello");
    expect(await libraryCmd(["sync"], t)).toBe(0);
    expect(lines.join("")).toContain("fetched\to/hello");
    expect(await libraryCmd(["verify"], t)).toBe(0);
    expect(await libraryCmd(["sync", "nope"], t)).toBe(2);
    expect(await libraryCmd(["bogus"], t)).toBe(2);
  } finally {
    srv.stop(true);
  }
});

test("library export and import through the CLI", async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "bundlecli-"));
  dirs.push(d);
  const items = path.join(d, "items");
  fs.mkdirSync(items);
  const pin = path.join(d, "pin.md");
  fs.writeFileSync(pin, "---\nname: a\n---\nbody");
  const { hashSource } = await import("../../../src/core/registry/lock");
  fs.writeFileSync(path.join(items, "a.yaml"), `id: o/a\ntype: agent\nname: A\nsummary: s\ntrust: vetted\ntier: dormant\nactivation: {}\nsource: { repo: o/r, commit: ${"b".repeat(40)}, path: a.md, license: MIT, sha256: ${await hashSource(pin)} }\n`);
  const env = (home: string) => ({ ...realOs(), env: { ...process.env, LOADOUT_HOME: home, LOADOUT_REGISTRY_DIR: items } });
  const src = path.join(d, "src");
  fs.mkdirSync(path.join(src, "library"), { recursive: true });
  fs.copyFileSync(pin, path.join(src, "library", "o__a.md"));
  const file = path.join(d, "b.tar.zst");
  expect(await libraryCmd(["export", file], env(src))).toBe(0);
  const dst = path.join(d, "dst");
  expect(await libraryCmd(["import", file], env(dst))).toBe(0);
  expect(lines.join("")).toContain("imported\to/a");
  expect(fs.readFileSync(path.join(dst, "library", "o__a.md"), "utf8")).toContain("body");
  expect(await libraryCmd(["import"], env(dst))).toBe(2);
  expect(await libraryCmd(["import", path.join(d, "missing")], env(dst))).toBe(1);
});

test("quiet swallows stdout, restores it, and turns a nonzero exit into a failure (doctor --fix --json stays clean)", async () => {
  const { quiet } = await import("../../../src/cli/registry");
  const w = process.stdout.write;
  const seen: string[] = [];
  process.stdout.write = ((s: string) => (seen.push(String(s)), true)) as typeof process.stdout.write;
  let inner: typeof w | undefined;
  let err: unknown;
  try {
    await quiet(async () => (inner = process.stdout.write, process.stdout.write("noise\n"), 0));
    await quiet(async () => 1).catch((e) => (err = e));
  } finally {
    const restored = process.stdout.write;
    process.stdout.write = w;
    expect(restored).not.toBe(inner);
  }
  expect(seen).toEqual([]);
  expect((err as Error).message).toBe("exit 1");
});
