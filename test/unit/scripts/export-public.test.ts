import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { exportPublic, privateStrings, type Private } from "../../../scripts/export-public";

const dirs: string[] = [];
afterEach(async () => { for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

const NONE: Private = { replace: [], forbid: [] };
const temp = async () => { const d = await mkdtemp(join(tmpdir(), "export-")); dirs.push(d); return d; };
const put = async (root: string, file: string, data: string | Uint8Array) => {
  await mkdir(dirname(join(root, file)), { recursive: true });
  await writeFile(join(root, file), data);
};
const git = (cwd: string, ...args: string[]) => {
  const r = Bun.spawnSync(["git", ...args], { cwd });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
};
async function repo(files: Record<string, string | Uint8Array>): Promise<string> {
  const src = await temp();
  git(src, "init", "-q");
  for (const [f, data] of Object.entries(files)) await put(src, f, data);
  git(src, "add", "-A");
  return src;
}

test("exports allowed files only", async () => {
  const keep = ["src/a.ts", "README.md", "docs/FAQ.md", ".gitattributes"];
  const drop = [".planning/x.md", "CLAUDE.md", "docs/superpowers/s.md", "docs/ingest-manifest.yaml", "notes.txt", "docs/NIGHT-SUMMARY.md", "docs/REVIEW-2026-12-02.md", "docs/agents/domain.md"];
  const src = await repo(Object.fromEntries([...keep, ...drop].map((f) => [f, "x"])));
  await put(src, "src/untracked.ts", "x");
  const dest = await temp();
  expect(await exportPublic({ src, dest, private: NONE })).toEqual({ files: keep.length, leaks: [] });
  for (const f of keep) expect(existsSync(join(dest, f)), f).toBe(true);
  for (const f of [...drop, "src/untracked.ts"]) expect(existsSync(join(dest, f)), f).toBe(false);
});

test("rewrites private paths, longest first", async () => {
  const src = await repo({ "docs/a.md": "cd /priv/me/repo && ls /priv/me" });
  const dest = await temp();
  const r = await exportPublic({ src, dest, private: { replace: [["/priv/me", "/work"], ["/priv/me/repo", "/work/loadout"]], forbid: ["/priv/me"] } });
  expect(await readFile(join(dest, "docs/a.md"), "utf8")).toBe("cd /work/loadout && ls /work");
  expect(r.leaks).toEqual([]);
});

test("reports leaks in content, path and binary file", async () => {
  const src = await repo({ "src/c.ts": "me@private.test", "src/me@private.test.ts": "ok", "assets/b.bin": new Uint8Array([0, ...Buffer.from("me@private.test")]), "src/k.ts": `key sk-test-12345` });
  const r = await exportPublic({ src, dest: await temp(), private: { replace: [], forbid: ["me@private.test", /sk-test-\d{5}/] } });
  expect(r.leaks.map((l) => l.split(":")[0]).sort()).toEqual(["assets/b.bin", "src/c.ts", "src/k.ts", "src/me@private.test.ts"]);
});

test("refuses an unsafe destination and deletes nothing", async () => {
  const src = await repo({ "src/a.ts": "x" });
  const plain = await temp();
  await put(plain, "mine.txt", "keep");
  const other = await repo({ "mine.txt": "keep" });
  for (const dest of [src, join(src, "out"), dirname(src), plain, other]) {
    await expect(exportPublic({ src, dest, private: NONE }), dest).rejects.toThrow("refusing");
  }
  for (const d of [plain, other]) expect(existsSync(join(d, "mine.txt"))).toBe(true);
  expect(existsSync(join(src, "src/a.ts"))).toBe(true);
});

test("removes files that left the source and keeps .git", async () => {
  const src = await repo({ "src/a.ts": "x", "src/old.ts": "x" });
  const dest = await temp();
  git(dest, "init", "-q");
  await exportPublic({ src, dest, private: NONE });
  git(src, "rm", "-qf", "src/old.ts");
  await exportPublic({ src, dest, private: NONE });
  expect(existsSync(join(dest, "src/old.ts"))).toBe(false);
  expect(existsSync(join(dest, "src/a.ts"))).toBe(true);
  expect(existsSync(join(dest, ".git/HEAD"))).toBe(true);
});

test("sets the public clone's commit address", async () => {
  const src = await repo({ "src/a.ts": "x" });
  const dest = await temp();
  git(dest, "init", "-q");
  await exportPublic({ src, dest, private: NONE, author: "1+me@users.noreply.github.com" });
  expect(Bun.spawnSync(["git", "config", "--local", "user.email"], { cwd: dest }).stdout.toString().trim()).toBe("1+me@users.noreply.github.com");
});

test("leaves nothing to commit when it finds a leak", async () => {
  const src = await repo({ "src/a.ts": "fine", "src/b.ts": "me@private.test" });
  const dest = await temp();
  git(dest, "init", "-q");
  const r = await exportPublic({ src, dest, private: { replace: [], forbid: ["me@private.test"] } });
  expect(r.leaks).toHaveLength(1);
  expect(await readdir(dest)).toEqual([".git"]);
});

test("privateStrings tolerates a repo with no user.email configured", async () => {
  const src = await repo({ "a.txt": "x" });
  git(src, "-c", "user.email=me@example.org", "-c", "user.name=me", "commit", "-qm", "c");
  const keep = { g: process.env.GIT_CONFIG_GLOBAL, n: process.env.GIT_CONFIG_NOSYSTEM };
  process.env.GIT_CONFIG_GLOBAL = join(src, "no-such-config");
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  try {
    expect(privateStrings(src).forbid).toContain("me@example.org");
  } finally {
    for (const [k, v] of [["GIT_CONFIG_GLOBAL", keep.g], ["GIT_CONFIG_NOSYSTEM", keep.n]] as const) v === undefined ? delete process.env[k] : (process.env[k] = v);
  }
});
