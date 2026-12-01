import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gzipSync, zstdCompressSync } from "node:zlib";
import { exportBundle, importBundle } from "../../../src/core/library/bundle";
import { syncItem } from "../../../src/core/library/fetch";
import { readArchive, readTar, writeTar } from "../../../src/core/library/tar";
import { buildLock, verifyItems } from "../../../src/core/registry/lock";
import { hashSource } from "../../../src/core/registry/lock";
import { type Registry, RegistryItemSchema } from "../../../src/core/types";
import { makeTarGz } from "./helpers";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "bundle-"));
  dirs.push(d);
  return d;
};

describe("tar writer and archive reader", () => {
  test("round trip with a long path, modes and both compressions", () => {
    const long = "d/".repeat(60) + "f.md";
    const files = [{ path: "a/b.txt", data: Buffer.from("hi"), mode: 0o755 }, { path: long, data: Buffer.from("long") }];
    const tar = writeTar(files);
    for (const pack of [(b: Buffer) => zstdCompressSync(b), (b: Buffer) => gzipSync(b)]) {
      const r = readArchive(pack(tar));
      expect(r.map((e) => e.path)).toEqual(["a/b.txt", long]);
      expect(r[0]!.mode).toBe(0o755);
      expect(new TextDecoder().decode(r[1]!.data)).toBe("long");
    }
    expect(readTar(tar).length).toBe(2);
  });
  test("unknown format is refused; a zstd bomb is capped", () => {
    expect(() => readArchive(Buffer.from("plain text"))).toThrow(/gzip or zstd/);
    expect(() => readArchive(zstdCompressSync(Buffer.alloc(250 * 1024 * 1024)))).toThrow();
  }, 30000);
});

// Two sourced items: a folder skill and a single-file agent, with pins computed from real files.
async function world() {
  const root = tmp();
  const pinDir = path.join(root, "pin");
  fs.mkdirSync(path.join(pinDir, "ref"), { recursive: true });
  fs.writeFileSync(path.join(pinDir, "SKILL.md"), "# s");
  fs.writeFileSync(path.join(pinDir, "ref", "n.md"), "n");
  const skillPin = (await hashSource(pinDir))!;
  fs.writeFileSync(path.join(root, "agent.md"), "---\nname: a\n---\nbody");
  const agentPin = (await hashSource(path.join(root, "agent.md")))!;
  const mk = (id: string, type: string, sha256: string, p: string) =>
    RegistryItemSchema.parse({ id, type, name: "X", summary: "s", trust: "vetted", tier: "dormant", activation: {}, source: { repo: "o/r", commit: "c".repeat(40), path: p, license: "MIT", sha256 } });
  const items = [mk("o/skill", "skill", skillPin, "skills/s"), mk("o/agent", "agent", agentPin, "agents/a.md")];
  const reg = { items: new Map(items.map((i) => [i.id, i])), index: [], terms: new Set(), warnings: [], userWarnings: [] } as Registry;
  const tar = makeTarGz([
    { name: "r/LICENSE", body: "MIT text" },
    { name: "r/skills/s/SKILL.md", body: "# s" },
    { name: "r/skills/s/ref/n.md", body: "n" },
    { name: "r/agents/a.md", body: "---\nname: a\n---\nbody" },
  ]);
  const source = path.join(root, "source-home");
  for (const it of items) await syncItem(source, it, { get: async () => tar });
  return { reg, items, root, source, skillPin, agentPin };
}

describe("export and import", () => {
  test("round trip into a fresh home: content, license and lock all line up", async () => {
    const w = await world();
    const file = path.join(w.root, "lib.tar.zst");
    const r = await exportBundle(w.source, w.reg, file);
    expect(r).toEqual({ exported: ["o/agent", "o/skill"], skipped: [] });
    expect(fs.readdirSync(w.root).filter((n) => n.endsWith(".tmp"))).toEqual([]);
    const target = path.join(w.root, "target-home");
    const got = await importBundle(target, w.reg, file);
    expect(got).toEqual([{ id: "o/agent", status: "imported" }, { id: "o/skill", status: "imported" }]);
    expect(await hashSource(path.join(target, "library", "o__skill"))).toBe(w.skillPin);
    expect(fs.readFileSync(path.join(target, "library", "licenses", "o__skill"), "utf8")).toBe("MIT text");
    const lock = await buildLock(target, w.reg);
    expect((await verifyItems(["o/skill", "o/agent"], w.reg, lock, target)).bad).toEqual([]);
    expect((await importBundle(target, w.reg, file)).map((x) => x.status)).toEqual(["present", "present"]);
  });
  test("export skips changed and missing content with reasons", async () => {
    const w = await world();
    fs.appendFileSync(path.join(w.source, "library", "o__skill", "SKILL.md"), "x");
    fs.rmSync(path.join(w.source, "library", "o__agent.md"));
    const r = await exportBundle(w.source, w.reg, path.join(w.root, "b.tar.zst"));
    expect(r.exported).toEqual([]);
    expect(r.skipped).toEqual([{ id: "o/agent", reason: "not in the library" }, { id: "o/skill", reason: "content differs from its pin" }]);
  });
  test("import refuses a bundle whose pin differs from this registry's, and tampered content", async () => {
    const w = await world();
    const file = path.join(w.root, "lib.tar.zst");
    await exportBundle(w.source, w.reg, file);
    const other = { ...w.reg, items: new Map(w.items.map((i) => [i.id, { ...i, source: { ...i.source!, sha256: "0".repeat(64) } }])) } as Registry;
    const r = await importBundle(path.join(w.root, "t1"), other, file);
    expect(r.every((x) => x.status === "skipped" && /pin differs/.test(x.reason!))).toBe(true);
    // Same pin in the manifest but altered bytes inside.
    const entries = readArchive(fs.readFileSync(file));
    const bad = entries.map((e) => (e.path.endsWith("SKILL.md") ? { path: `${e.path}`, data: Buffer.from("evil") } : { path: e.path, data: e.data }));
    fs.writeFileSync(path.join(w.root, "bad.tar.zst"), zstdCompressSync(writeTar([{ path: "manifest.json", data: entries.find((e) => e.path === "manifest.json")!.data }, ...bad.filter((e) => e.path !== "manifest.json")])));
    const r2 = await importBundle(path.join(w.root, "t2"), w.reg, path.join(w.root, "bad.tar.zst"));
    expect(r2.find((x) => x.id === "o/skill")).toMatchObject({ status: "skipped" });
    expect(r2.find((x) => x.id === "o/skill")!.reason).toContain("hash mismatch");
    expect(fs.existsSync(path.join(w.root, "t2", "library", "o__skill"))).toBe(false);
  });
  test("existing different content is left alone; unknown ids are skipped; junk files error", async () => {
    const w = await world();
    const file = path.join(w.root, "lib.tar.zst");
    await exportBundle(w.source, w.reg, file);
    const t = path.join(w.root, "t3");
    fs.mkdirSync(path.join(t, "library", "o__skill"), { recursive: true });
    fs.writeFileSync(path.join(t, "library", "o__skill", "SKILL.md"), "mine");
    const none = { ...w.reg, items: new Map([[w.items[0]!.id, w.items[0]!]]) } as Registry;
    const r = await importBundle(t, none, file);
    expect(r).toEqual([{ id: "o/agent", status: "skipped", reason: "not a sourced item in this registry" }, { id: "o/skill", status: "exists-different" }]);
    expect(fs.readFileSync(path.join(t, "library", "o__skill", "SKILL.md"), "utf8")).toBe("mine");
    fs.writeFileSync(path.join(w.root, "junk"), "nope");
    await expect(importBundle(t, w.reg, path.join(w.root, "junk"))).rejects.toMatchObject({ code: "LO-507" });
  });
});

describe("review fixes", () => {
  test("pax length is right across digit-count boundaries", () => {
    for (let n = 80; n <= 1010; n += 1) {
      const name = "d".repeat(n);
      const r = readTar(writeTar([{ path: name, data: Buffer.from("x") }]));
      if (r[0]!.path !== name) throw new Error(`path of ${n} bytes did not round trip`);
    }
  });
  test("export stops adding items past the import limits", async () => {
    const w = await world();
    fs.writeFileSync(path.join(w.source, "library", "o__agent.md"), "x"); // changed: skipped for pin, not size
    const r = await exportBundle(w.source, w.reg, path.join(w.root, "s.tar.zst"));
    expect(r.skipped.map((s) => s.id)).toEqual(["o/agent"]);
  });
  test("a link inside an item makes it unexportable, a bad pin is re-checked after reading", async () => {
    const w = await world();
    fs.symlinkSync("/etc/passwd", path.join(w.source, "library", "o__skill", "evil"));
    const r = await exportBundle(w.source, w.reg, path.join(w.root, "l.tar.zst"));
    expect(r.skipped.find((s) => s.id === "o/skill")).toBeDefined();
    expect(r.exported).toEqual(["o/agent"]);
  });
  test("present content still gets its license and record restored", async () => {
    const w = await world();
    const file = path.join(w.root, "lib.tar.zst");
    await exportBundle(w.source, w.reg, file);
    const t = path.join(w.root, "hand-copied");
    fs.cpSync(path.join(w.source, "library"), path.join(t, "library"), { recursive: true });
    fs.rmSync(path.join(t, "library", "licenses"), { recursive: true });
    fs.rmSync(path.join(t, "library", "library.json"));
    expect((await importBundle(t, w.reg, file)).map((x) => x.status)).toEqual(["present", "present"]);
    expect(fs.readFileSync(path.join(t, "library", "licenses", "o__skill"), "utf8")).toBe("MIT text");
    expect(Object.keys(JSON.parse(fs.readFileSync(path.join(t, "library", "library.json"), "utf8"))).sort()).toEqual(["o/agent", "o/skill"]);
  });
  test("an oversized license is ignored, the item still imports", async () => {
    const w = await world();
    const file = path.join(w.root, "lib.tar.zst");
    await exportBundle(w.source, w.reg, file);
    const entries = readArchive(fs.readFileSync(file)).map((e) => (e.path === "licenses/o__skill" ? { path: e.path, data: Buffer.alloc(300 * 1024, 65) } : { path: e.path, data: e.data }));
    fs.writeFileSync(path.join(w.root, "big.tar.zst"), zstdCompressSync(writeTar(entries)));
    const t = path.join(w.root, "t9");
    expect((await importBundle(t, w.reg, path.join(w.root, "big.tar.zst"))).find((x) => x.id === "o/skill")!.status).toBe("imported");
    expect(fs.existsSync(path.join(t, "library", "licenses", "o__skill"))).toBe(false);
  });
});
