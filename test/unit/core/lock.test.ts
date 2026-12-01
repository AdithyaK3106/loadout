import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildLock, hashSource, itemSource, lockFile, readLock, readLockState, verifyItems } from "../../../src/core/registry/lock";
import { loadRegistry } from "../../../src/core/registry/load";
import { writeJsonAtomic } from "../../../src/platform/fsx";

const reg = await loadRegistry(path.resolve(import.meta.dir, "../../../registry/items"));
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
function home() {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), "lock-"));
  dirs.push(h);
  fs.cpSync("test/fixtures/library", path.join(h, "library"), { recursive: true });
  return h;
}
const SKILL = "obra/superpowers/test-driven-development";
const AGENT = "anthropics/code-reviewer";

describe("itemSource and hashSource", () => {
  test("sources by type", () => {
    const h = "/h";
    expect(itemSource(h, reg.items.get(SKILL)!)).toBe(path.join(h, "library", "obra__superpowers__test-driven-development"));
    expect(itemSource(h, reg.items.get(AGENT)!)).toBe(path.join(h, "library", "anthropics__code-reviewer.md"));
    expect(itemSource(h, reg.items.get("ponytail")!)).toBe(path.resolve(h, "library", "ponytail.md"));
    expect(itemSource(h, reg.items.get("upstash/context7")!)).toBeNull();
  });
  test("a mode text_file outside the library has no source", () => {
    const evil = { ...reg.items.get("ponytail")!, activation: { mode: { text_file: "../x" } } };
    expect(itemSource("/h", evil)).toBeNull();
  });
  test("file and folder hashes are stable and content-sensitive", async () => {
    const h = home();
    const f = path.join(h, "library", "ponytail.md");
    const a = await hashSource(f);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(await hashSource(f)).toBe(a);
    fs.appendFileSync(f, "x");
    expect(await hashSource(f)).not.toBe(a);
    expect(await hashSource(path.join(h, "library", "nope"))).toBeNull();
    expect(await hashSource(path.join(h, "library", "obra__superpowers__test-driven-development"))).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("buildLock / verifyItems", () => {
  test("DOGFOOD #77: a mode with inline text and no library file passes; once a file was locked, losing it does not", async () => {
    const h = home();
    const f = path.join(h, "library", "ponytail.md");
    const locked = await buildLock(h, reg);
    fs.rmSync(f);
    expect((await verifyItems(["ponytail"], reg, locked, h)).bad).toEqual([{ id: "ponytail", reason: "content missing" }]);
    const fresh = await buildLock(h, reg);
    expect((await verifyItems(["ponytail"], reg, fresh, h)).ok).toEqual(["ponytail"]);
    fs.symlinkSync(path.join(h, "library", "nowhere"), f); // something sits there unverified
    expect((await verifyItems(["ponytail"], reg, fresh, h)).ok).toEqual([]);
  });
  test("lock lists library-backed items; round trip through disk", async () => {
    const h = home();
    const lock = await buildLock(h, reg, new Date("2026-01-01T00:00:00Z"));
    expect(Object.keys(lock.items)).toContain(SKILL);
    expect(Object.keys(lock.items)).not.toContain("upstash/context7");
    expect(lock.items[SKILL]!.sha256).toMatch(/^[0-9a-f]{64}$/);
    fs.mkdirSync(path.join(h, "registry"), { recursive: true });
    await writeJsonAtomic(lockFile(h), lock);
    expect(await readLock(h)).toEqual(lock);
  });
  test("readLock: absent or malformed gives undefined", async () => {
    const h = home();
    expect(await readLock(h)).toBeUndefined();
    fs.mkdirSync(path.join(h, "registry"));
    fs.writeFileSync(lockFile(h), "{not json");
    expect(await readLock(h)).toBeUndefined();
  });
  test("verify: ok, changed, missing, not in lock, no lock", async () => {
    const h = home();
    const lock = await buildLock(h, reg);
    expect((await verifyItems([SKILL, AGENT, "ponytail"], reg, lock, h)).bad).toEqual([]);
    fs.appendFileSync(path.join(h, "library", "ponytail.md"), "tampered");
    fs.rmSync(path.join(h, "library", "anthropics__code-reviewer.md"));
    const v = await verifyItems([SKILL, AGENT, "ponytail"], reg, lock, h);
    expect(v.ok).toEqual([SKILL]);
    expect(v.bad).toEqual([
      { id: AGENT, reason: "content missing" },
      { id: "ponytail", reason: "content changed since build" },
    ]);
    delete lock.items[SKILL];
    expect((await verifyItems([SKILL], reg, lock, h)).bad).toEqual([{ id: SKILL, reason: "not in lock" }]);
    expect((await verifyItems([SKILL, "ponytail"], reg, undefined, h)).bad).toEqual([]);
  });
  test("items with no library content always pass", async () => {
    expect((await verifyItems(["upstash/context7"], reg, { schema_version: 1, built_at: "", items: {} }, "/h")).ok).toEqual(["upstash/context7"]);
  });
});

describe("review fixes", () => {
  test("a symlinked library file hashes as missing", async () => {
    const h = home();
    fs.writeFileSync(path.join(h, "outside.txt"), "x");
    fs.rmSync(path.join(h, "library", "ponytail.md"));
    fs.symlinkSync(path.join(h, "outside.txt"), path.join(h, "library", "ponytail.md"));
    expect(await hashSource(path.join(h, "library", "ponytail.md"))).toBeNull();
  });
  test("readLockState tells absent from invalid", async () => {
    const h = home();
    expect((await readLockState(h)).state).toBe("absent");
    fs.mkdirSync(path.join(h, "registry"));
    fs.writeFileSync(lockFile(h), JSON.stringify({ schema_version: 2 }));
    expect((await readLockState(h)).state).toBe("invalid");
  });
});
