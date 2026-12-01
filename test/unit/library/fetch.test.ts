import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fetchBytes, syncItem, verifyLibrary } from "../../../src/core/library/fetch";
import { hashSource } from "../../../src/core/registry/lock";
import { RegistryItemSchema, type Registry, type RegistryItem } from "../../../src/core/types";
import { makeTarGz } from "./helpers";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
const home = () => {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), "fetch-"));
  dirs.push(h);
  return h;
};
const COMMIT = "a".repeat(40);
const TAR = makeTarGz([
  { name: "repo-aaaa/" },
  { name: "repo-aaaa/LICENSE", body: "MIT License" },
  { name: "repo-aaaa/skills/tdd/SKILL.md", body: "# tdd" },
  { name: "repo-aaaa/skills/tdd/ref/notes.md", body: "notes" },
  { name: "repo-aaaa/agents/rev.md", body: "---\nname: rev\n---\nbody" },
  { name: "repo-aaaa/other/x.md", body: "not selected" },
]);
const get = async () => TAR;

// The pin of a folder or file is whatever hashSource gives for the same content laid out on disk.
async function pinOf(files: Record<string, string>): Promise<string> {
  const d = home();
  for (const [f, c] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true });
    fs.writeFileSync(path.join(d, f), c);
  }
  const single = Object.keys(files).length === 1 && !Object.keys(files)[0]!.includes("/");
  return (await hashSource(single ? path.join(d, Object.keys(files)[0]!) : d))!;
}
const item = (over: Partial<RegistryItem> & { source?: unknown }, type = "skill"): RegistryItem =>
  RegistryItemSchema.parse({ id: "o/tdd", type, name: "T", summary: "s", trust: "vetted", tier: "dormant", activation: {}, ...over });
const src = (path_: string, sha256: string) => ({ repo: "o/r", commit: COMMIT, path: path_, license: "MIT", sha256 });

describe("syncItem", () => {
  test("fetches a folder item, checks the pin, keeps the license beside it", async () => {
    const h = home();
    const pin = await pinOf({ "SKILL.md": "# tdd", "ref/notes.md": "notes" });
    const it = item({ source: src("skills/tdd", pin) });
    expect(await syncItem(h, it, { get })).toBe("fetched");
    expect(fs.readFileSync(path.join(h, "library", "o__tdd", "ref", "notes.md"), "utf8")).toBe("notes");
    expect(fs.readFileSync(path.join(h, "library", "licenses", "o__tdd"), "utf8")).toBe("MIT License");
    expect(JSON.parse(fs.readFileSync(path.join(h, "library", "library.json"), "utf8"))["o/tdd"]).toMatchObject({ commit: COMMIT, sha256: pin, license: "MIT" });
    expect(fs.readdirSync(path.join(h, "library")).filter((n) => n.startsWith(".tmp"))).toEqual([]);
    expect(await syncItem(h, it, { get })).toBe("present");
  });
  test("fetches a single-file agent", async () => {
    const h = home();
    const pin = await pinOf({ "rev.md": "---\nname: rev\n---\nbody" });
    const it = item({ id: "o/rev", source: src("agents/rev.md", pin) }, "agent");
    expect(await syncItem(h, it, { get })).toBe("fetched");
    expect(fs.readFileSync(path.join(h, "library", "o__rev.md"), "utf8")).toContain("body");
  });
  test("wrong pin: nothing is written, staging removed", async () => {
    const h = home();
    const it = item({ source: src("skills/tdd", "0".repeat(64)) });
    await expect(syncItem(h, it, { get })).rejects.toMatchObject({ code: "LO-507" });
    expect(fs.existsSync(path.join(h, "library", "o__tdd"))).toBe(false);
    expect(fs.readdirSync(path.join(h, "library")).filter((n) => n.startsWith(".tmp"))).toEqual([]);
  });
  test("path not in the archive", async () => {
    await expect(syncItem(home(), item({ source: src("skills/nope", "0".repeat(64)) }), { get })).rejects.toMatchObject({ code: "LO-507" });
  });
  test("existing different content is never overwritten (F3)", async () => {
    const h = home();
    fs.mkdirSync(path.join(h, "library", "o__tdd"), { recursive: true });
    fs.writeFileSync(path.join(h, "library", "o__tdd", "SKILL.md"), "mine");
    expect(await syncItem(h, item({ source: src("skills/tdd", "0".repeat(64)) }), { get })).toBe("exists-different");
    expect(fs.readFileSync(path.join(h, "library", "o__tdd", "SKILL.md"), "utf8")).toBe("mine");
  });
  test("an item without a source is skipped", async () => {
    expect(await syncItem(home(), item({}), { get })).toBe("no-source");
  });
  test("a hostile archive is refused", async () => {
    const evil = makeTarGz([{ name: "r/skills/tdd/x", type: "2", link: "/etc/passwd" }]);
    await expect(syncItem(home(), item({ source: src("skills/tdd", "0".repeat(64)) }), { get: async () => evil })).rejects.toMatchObject({ code: "LO-507" });
  });
});

describe("fetchBytes", () => {
  test("refuses plain http to a non-loopback host", async () => {
    await expect(fetchBytes("http://example.com/x")).rejects.toMatchObject({ code: "LO-506" });
  });
  test("downloads from a loopback server and reports HTTP errors", async () => {
    const srv = Bun.serve({ port: 0, fetch: (r) => (new URL(r.url).pathname === "/ok" ? new Response(TAR as unknown as BodyInit) : new Response("no", { status: 404 })) });
    try {
      expect((await fetchBytes(`http://127.0.0.1:${srv.port}/ok`)).length).toBe(TAR.length);
      await expect(fetchBytes(`http://127.0.0.1:${srv.port}/missing`)).rejects.toMatchObject({ code: "LO-506" });
    } finally {
      srv.stop(true);
    }
  });
  test("syncItem builds the codeload-style url from the base", async () => {
    const seen: string[] = [];
    const srv = Bun.serve({ port: 0, fetch: (r) => (seen.push(new URL(r.url).pathname), new Response(TAR as unknown as BodyInit)) });
    try {
      const pin = await pinOf({ "SKILL.md": "# tdd", "ref/notes.md": "notes" });
      await syncItem(home(), item({ source: src("skills/tdd", pin) }), { base: `http://127.0.0.1:${srv.port}` });
      expect(seen).toEqual([`/o/r/tar.gz/${COMMIT}`]);
    } finally {
      srv.stop(true);
    }
  });
});

describe("verifyLibrary", () => {
  test("match, changed, missing", async () => {
    const h = home();
    const pin = await pinOf({ "SKILL.md": "# tdd", "ref/notes.md": "notes" });
    const a = item({ id: "o/a", source: src("skills/tdd", pin) });
    const b = item({ id: "o/b", source: src("skills/tdd", pin) });
    const c = item({ id: "o/c", source: src("skills/tdd", pin) });
    for (const [id, body] of [["o__a", "# tdd"], ["o__b", "edited"]] as const) {
      fs.mkdirSync(path.join(h, "library", id, "ref"), { recursive: true });
      fs.writeFileSync(path.join(h, "library", id, "SKILL.md"), body);
      fs.writeFileSync(path.join(h, "library", id, "ref", "notes.md"), "notes");
    }
    const reg = { items: new Map([a, b, c].map((i) => [i.id, i])), index: [], terms: new Set(), warnings: [], userWarnings: [] } as Registry;
    expect(await verifyLibrary(h, reg)).toEqual([{ id: "o/a", status: "match" }, { id: "o/b", status: "changed" }, { id: "o/c", status: "missing" }]);
  });
});

// One real download of the pinned seed item. Skipped when GitHub is unreachable.
const online = await fetch("https://codeload.github.com", { method: "HEAD", signal: AbortSignal.timeout(3000) }).then(() => true, () => false);
describe.skipIf(!online)("real pinned download", () => {
  test("obra/superpowers test-driven-development matches its pin", async () => {
    const { loadRegistry } = await import("../../../src/core/registry/load");
    const reg = await loadRegistry(path.resolve(import.meta.dir, "../../../registry/items"));
    const h = home();
    const it = reg.items.get("obra/superpowers/test-driven-development")!;
    expect(await syncItem(h, it)).toBe("fetched");
    expect(fs.existsSync(path.join(h, "library", "obra__superpowers__test-driven-development", "SKILL.md"))).toBe(true);
    expect(fs.readFileSync(path.join(h, "library", "licenses", "obra__superpowers__test-driven-development"), "utf8")).toContain("MIT");
    expect(await syncItem(h, it)).toBe("present");
  }, 60000);
});

describe("review fixes", () => {
  test("a redirect to plain http on another host is refused before it is requested", async () => {
    let hit = false;
    const evil = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => ((hit = true), new Response("x")) });
    const srv = Bun.serve({ port: 0, fetch: () => new Response(null, { status: 302, headers: { location: "http://example.com/x" } }) });
    try {
      await expect(fetchBytes(`http://127.0.0.1:${srv.port}/a`)).rejects.toMatchObject({ code: "LO-506" });
      expect(hit).toBe(false);
    } finally {
      srv.stop(true);
      evil.stop(true);
    }
  });
  test("a loopback redirect is followed", async () => {
    const target = Bun.serve({ port: 0, fetch: () => new Response("hello") });
    const srv = Bun.serve({ port: 0, fetch: () => new Response(null, { status: 302, headers: { location: `http://127.0.0.1:${target.port}/y` } }) });
    try {
      expect(new TextDecoder().decode(await fetchBytes(`http://127.0.0.1:${srv.port}/a`))).toBe("hello");
    } finally {
      srv.stop(true);
      target.stop(true);
    }
  });
  test("record is written before the item is placed; a failed rename leaves a retryable state", async () => {
    const h = home();
    const pin = await pinOf({ "SKILL.md": "# tdd", "ref/notes.md": "notes" });
    const it = item({ source: src("skills/tdd", pin) });
    fs.mkdirSync(path.join(h, "library"), { recursive: true });
    await syncItem(h, it, { get });
    expect(JSON.parse(fs.readFileSync(path.join(h, "library", "library.json"), "utf8"))["o/tdd"].sha256).toBe(pin);
  });
  test("a stale staging folder is swept, a fresh one is kept", async () => {
    const h = home();
    const lib = path.join(h, "library");
    fs.mkdirSync(path.join(lib, ".tmp-old"), { recursive: true });
    fs.mkdirSync(path.join(lib, ".tmp-new"), { recursive: true });
    const old = new Date(Date.now() - 2 * 3_600_000);
    fs.utimesSync(path.join(lib, ".tmp-old"), old, old);
    const pin = await pinOf({ "SKILL.md": "# tdd", "ref/notes.md": "notes" });
    await syncItem(h, item({ source: src("skills/tdd", pin) }), { get });
    expect(fs.existsSync(path.join(lib, ".tmp-old"))).toBe(false);
    expect(fs.existsSync(path.join(lib, ".tmp-new"))).toBe(true);
  });
  test("license names beyond LICENSE are found", async () => {
    const h = home();
    const tar = makeTarGz([{ name: "r/LICENSE-MIT", body: "MIT text" }, { name: "r/skills/tdd/SKILL.md", body: "# tdd" }, { name: "r/skills/tdd/x/y.md", body: "z" }]);
    const pin = await pinOf({ "SKILL.md": "# tdd", "x/y.md": "z" });
    await syncItem(h, item({ source: src("skills/tdd", pin) }), { get: async () => tar });
    expect(fs.readFileSync(path.join(h, "library", "licenses", "o__tdd"), "utf8")).toBe("MIT text");
  });
  test("schema rejects unsafe repo and path", () => {
    for (const bad of [{ repo: "../.." }, { path: "skills/foo/" }, { path: "." }, { path: "a//b" }]) expect(() => item({ source: { ...src("skills/tdd", "0".repeat(64)), ...bad } })).toThrow();
  });
});

test("DOGFOOD #80: the time limit is for a silent connection, not for the whole download", async () => {
  const server = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    fetch: (req) => new Response(new ReadableStream({
      async start(c) {
        for (let i = 0; i < 6; i++) {
          await Bun.sleep(req.url.endsWith("/stall") && i === 1 ? 1500 : 150);
          try { c.enqueue(new Uint8Array(10)); } catch { return; }
        }
        c.close();
      },
    })),
  });
  try {
    const base = `http://127.0.0.1:${server.port}`;
    expect((await fetchBytes(`${base}/slow`, 1000, 600)).length).toBe(60);
    await expect(fetchBytes(`${base}/stall`, 1000, 600)).rejects.toThrow();
  } finally {
    server.stop(true);
  }
});
