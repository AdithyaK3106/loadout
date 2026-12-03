import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { LoadoutError } from "../../../src/platform/errors";
import { type LinksDeps, MARKER, linkSkill, linksDeps, treeHash, unlinkSkill } from "../../../src/platform/links";
import { realOs } from "../../../src/platform/paths";

const dirs: string[] = [];
function tmp(): string {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "links-")));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function setup() {
  const d = tmp();
  const home = path.join(d, "home");
  const skill = path.join(home, "library", "s1");
  fs.mkdirSync(skill, { recursive: true });
  fs.writeFileSync(path.join(skill, "SKILL.md"), "hello");
  const o = { ...realOs(), env: { ...realOs().env, LOADOUT_HOME: home } };
  return { d, home, skill, skills: path.join(d, "skills"), os: o };
}
const code = (p: Promise<unknown>) => p.then(() => "ok", (e) => (e instanceof LoadoutError ? e.code : String(e)));
const err = (c: string) => Object.assign(new Error(c), { code: c });

describe("linkSkill", () => {
  test("bad names are refused with LO-101", async () => {
    const t = setup();
    for (const n of ["../x", "LO-A", "lo-", "lo-a/b", "lo-" + "a".repeat(49)]) {
      expect(await code(linkSkill(n, t.skill, t.skills, t.os))).toBe("LO-101");
    }
    expect(fs.existsSync(t.skills)).toBe(false);
  });

  test("targets outside library incl. library-evil and symlink escape are refused", async () => {
    const t = setup();
    const evil = path.join(t.home, "library-evil", "s");
    fs.mkdirSync(evil, { recursive: true });
    const outside = path.join(t.d, "outside");
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, path.join(t.home, "library", "esc"));
    for (const target of [path.join(t.home, "library", "..", "outside"), evil, path.join(t.home, "library", "esc"), path.join(t.home, "library")]) {
      expect(await code(linkSkill("lo-a", target, t.skills, t.os))).toBe("LO-504");
    }
    expect(fs.existsSync(t.skills)).toBe(false);
  });

  test("destination exists is refused and left untouched", async () => {
    const t = setup();
    fs.mkdirSync(path.join(t.skills, "lo-a"), { recursive: true });
    fs.writeFileSync(path.join(t.skills, "lo-a", "mine"), "x");
    expect(await code(linkSkill("lo-a", t.skill, t.skills, t.os))).toBe("LO-504");
    expect(fs.readFileSync(path.join(t.skills, "lo-a", "mine"), "utf8")).toBe("x");
  });

  test.if(process.platform !== "win32")("real symlink on linux", async () => {
    const t = setup();
    const r = await linkSkill("lo-a", t.skill, t.skills, t.os);
    expect(r.method).toBe("symlink");
    expect(fs.lstatSync(r.path).isSymbolicLink()).toBe(true);
    expect(fs.realpathSync.native(r.path)).toBe(fs.realpathSync.native(t.skill));
  });

  test("junction on win32, dir on darwin", async () => {
    const t = setup();
    const types: unknown[] = [];
    const mk = (platform: NodeJS.Platform): LinksDeps => ({
      ...linksDeps,
      platform,
      symlink: (async (...a: unknown[]) => void types.push(a[2])) as LinksDeps["symlink"],
    });
    expect((await linkSkill("lo-a", t.skill, t.skills, t.os, mk("win32"))).method).toBe("junction");
    expect((await linkSkill("lo-b", t.skill, t.skills, t.os, mk("darwin"))).method).toBe("symlink");
    expect(types).toEqual(["junction", "dir"]);
  });

  for (const [platform, c] of [["win32", "EPERM"], ["linux", "ENOTSUP"]] as const) {
    test(`${c} falls back to copy with marker`, async () => {
      const t = setup();
      const deps: LinksDeps = { ...linksDeps, platform, symlink: async () => { throw err(c); } };
      const r = await linkSkill("lo-a", t.skill, t.skills, t.os, deps);
      expect(r.method).toBe("copy");
      expect(fs.lstatSync(r.path).isDirectory()).toBe(true);
      expect(fs.readFileSync(path.join(r.path, "SKILL.md"), "utf8")).toBe("hello");
      const m = JSON.parse(fs.readFileSync(path.join(r.path, MARKER), "utf8"));
      expect(m).toEqual({ id: "lo-a", src: t.skill, hash: await treeHash(r.path) });
    });
  }

  // CR-01: a folder that appears between the existence check and the link must never be copied into or marked.
  test("EEXIST from symlink fails closed: user folder untouched, no copy, no marker", async () => {
    const t = setup();
    const dst = path.join(t.skills, "lo-a");
    let missed = false;
    const deps: LinksDeps = {
      ...linksDeps,
      lstat: (async (p: string) => {
        if (p === dst && !missed) {
          missed = true;
          fs.mkdirSync(dst, { recursive: true }); // another process wins the race
          fs.writeFileSync(path.join(dst, "own.md"), "mine");
          throw err("ENOENT");
        }
        return linksDeps.lstat(p);
      }) as LinksDeps["lstat"],
    };
    expect(await code(linkSkill("lo-a", t.skill, t.skills, t.os, deps))).toBe("LO-504");
    expect(fs.readdirSync(dst)).toEqual(["own.md"]);
    expect(fs.readdirSync(t.skills)).toEqual(["lo-a"]);
    await expect(unlinkSkill("lo-a", t.skills, t.os)).rejects.toBeInstanceOf(LoadoutError);
    expect(fs.readFileSync(path.join(dst, "own.md"), "utf8")).toBe("mine");
  });

  test("a link that appears during the copy is kept; only the staging folder is removed", async () => {
    const t = setup();
    const dst = path.join(t.skills, "lo-a");
    const other = path.join(t.home, "library", "s2");
    fs.mkdirSync(other);
    const deps: LinksDeps = {
      ...linksDeps,
      symlink: async () => { throw err("EPERM"); },
      cp: (async (...a: Parameters<LinksDeps["cp"]>) => {
        await linksDeps.cp(...a);
        fs.symlinkSync(other, dst); // the other process's link
      }) as LinksDeps["cp"],
    };
    expect(await code(linkSkill("lo-a", t.skill, t.skills, t.os, deps))).toBe("LO-504");
    expect(fs.realpathSync.native(dst)).toBe(other);
    expect(fs.readdirSync(t.skills)).toEqual(["lo-a"]);
  });

  for (const c of ["EPERM", "EACCES"]) {
    test(`win32 ${c} on rename with an entry at dst gives LO-504 and removes staging`, async () => {
      const t = setup();
      const dst = path.join(t.skills, "lo-a");
      const deps: LinksDeps = {
        ...linksDeps,
        platform: "win32",
        symlink: async () => { throw err("EPERM"); },
        rename: (async () => { fs.mkdirSync(dst); throw err(c); }) as LinksDeps["rename"],
      };
      expect(await code(linkSkill("lo-a", t.skill, t.skills, t.os, deps))).toBe("LO-504");
      expect(fs.readdirSync(t.skills)).toEqual(["lo-a"]);
    });
  }

  test("win32 EPERM on rename with nothing at dst propagates EPERM", async () => {
    const t = setup();
    const deps: LinksDeps = {
      ...linksDeps,
      platform: "win32",
      symlink: async () => { throw err("EPERM"); },
      rename: (async () => { throw err("EPERM"); }) as LinksDeps["rename"],
    };
    expect(await code(linkSkill("lo-a", t.skill, t.skills, t.os, deps))).toContain("EPERM");
    expect(fs.readdirSync(t.skills)).toEqual([]);
  });

  test.skipIf(process.platform !== "win32")("win32 only: junctions do not exist elsewhere; real junction round trip", async () => {
    const t = setup();
    const r = await linkSkill("lo-a", t.skill, t.skills, t.os);
    expect(r.method).toBe("junction");
    const st = fs.lstatSync(r.path);
    expect(`lstat symlink=${st.isSymbolicLink()} dir=${st.isDirectory()}`).toBe("lstat symlink=true dir=false"); // message records what lstat reports
    await unlinkSkill("lo-a", t.skills, t.os);
    expect(fs.existsSync(r.path)).toBe(false);
    expect(fs.readFileSync(path.join(t.skill, "SKILL.md"), "utf8")).toBe("hello");
  });

  test.skipIf(process.platform !== "win32")("win32 only: long paths do not exist elsewhere; ~300 char path works", async () => {
    const t = setup();
    const deep = path.join(t.d, ...Array(6).fill("d".repeat(45)));
    fs.mkdirSync(deep, { recursive: true });
    const { writeJsonAtomic, readJsonWithBak } = await import("../../../src/platform/fsx");
    const f = path.join(deep, "a.json");
    await writeJsonAtomic(f, { v: 1 });
    expect(await readJsonWithBak(f)).toEqual({ value: { v: 1 }, recovered: false });
    const deps: LinksDeps = { ...linksDeps, symlink: async () => { throw err("EPERM"); } };
    const r = await linkSkill("lo-a", t.skill, deep, t.os, deps);
    expect(r.method).toBe("copy");
    await treeHash(r.path, deps);
    fs.rmSync(deep, { recursive: true, force: true });
    expect(fs.existsSync(deep)).toBe(false);
  });

  test("a link error other than unsupported propagates and never copies", async () => {
    const t = setup();
    const deps: LinksDeps = { ...linksDeps, symlink: async () => { throw err("EIO"); } };
    expect(await code(linkSkill("lo-a", t.skill, t.skills, t.os, deps))).toContain("EIO");
    expect(fs.readdirSync(t.skills)).toEqual([]);
  });

  // WR-07: a link inside a library skill (even one named like the marker) would let Claude Code read outside the library.
  for (const inner of ["leak.md", path.join("sub", "deep.md"), MARKER]) {
    test(`a library skill containing a link (${inner}) is refused, nothing created`, async () => {
      const t = setup();
      const secret = path.join(t.d, "id_ed25519");
      fs.writeFileSync(secret, "key");
      fs.mkdirSync(path.join(t.skill, "sub"));
      fs.symlinkSync(secret, path.join(t.skill, inner));
      expect(await code(linkSkill("lo-a", t.skill, t.skills, t.os))).toBe("LO-504");
      expect(fs.existsSync(t.skills)).toBe(false);
    });
  }

  // CR-02: a symlinked marker (or any link) in the library must not be followed or copied.
  test("copy never writes through a planted marker link and copies no links", async () => {
    const t = setup();
    const victim = path.join(t.d, "victim.json");
    fs.writeFileSync(victim, "secret");
    const deps: LinksDeps = {
      ...linksDeps,
      symlink: async () => { throw err("EPERM"); },
      cp: (async (...a: Parameters<LinksDeps["cp"]>) => {
        // planted after any pre-copy check, so only the copy itself can stop it
        fs.symlinkSync(victim, path.join(t.skill, MARKER));
        fs.symlinkSync(victim, path.join(t.skill, "leak.md"));
        return linksDeps.cp(...a);
      }) as LinksDeps["cp"],
    };
    const r = await linkSkill("lo-a", t.skill, t.skills, t.os, deps);
    expect(r.method).toBe("copy");
    expect(fs.readFileSync(victim, "utf8")).toBe("secret");
    expect(fs.readdirSync(r.path).sort()).toEqual([MARKER, "SKILL.md"].sort());
    expect(fs.lstatSync(path.join(r.path, MARKER)).isFile()).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(r.path, MARKER), "utf8")).id).toBe("lo-a");
  });

  test("a regular marker file shipped by the library is replaced by loadout's own", async () => {
    const t = setup();
    fs.writeFileSync(path.join(t.skill, MARKER), '{"id":"lo-other"}');
    const deps: LinksDeps = { ...linksDeps, symlink: async () => { throw err("EPERM"); } };
    const r = await linkSkill("lo-a", t.skill, t.skills, t.os, deps);
    expect(JSON.parse(fs.readFileSync(path.join(r.path, MARKER), "utf8"))).toMatchObject({ id: "lo-a", src: t.skill });
  });

  test("failed copy propagates the OS error (fail open, WR-08) and leaves no folder", async () => {
    const t = setup();
    const deps: LinksDeps = {
      ...linksDeps,
      symlink: async () => { throw err("EPERM"); },
      cp: (async (_s: unknown, dst: unknown) => {
        fs.mkdirSync(dst as string);
        throw err("ENOSPC");
      }) as LinksDeps["cp"],
    };
    expect(await code(linkSkill("lo-a", t.skill, t.skills, t.os, deps))).toContain("ENOSPC");
    expect(fs.readdirSync(t.skills)).toEqual([]);
  });
});

describe("unlinkSkill", () => {
  test("symlink removed, library target survives", async () => {
    const t = setup();
    const r = await linkSkill("lo-a", t.skill, t.skills, t.os);
    await unlinkSkill("lo-a", t.skills, t.os);
    expect(fs.existsSync(r.path)).toBe(false);
    expect(fs.readFileSync(path.join(t.skill, "SKILL.md"), "utf8")).toBe("hello");
  });

  test("marked copy removed", async () => {
    const t = setup();
    const deps: LinksDeps = { ...linksDeps, symlink: async () => { throw err("EPERM"); } };
    const r = await linkSkill("lo-a", t.skill, t.skills, t.os, deps);
    await unlinkSkill("lo-a", t.skills, t.os);
    expect(fs.existsSync(r.path)).toBe(false);
  });

  // WR-04: user edits inside a marked copy must not be deleted.
  for (const [label, edit] of [
    ["edited file", (p: string) => fs.writeFileSync(path.join(p, "SKILL.md"), "my notes")],
    ["added file", (p: string) => fs.writeFileSync(path.join(p, "mine.md"), "x")],
    ["removed file", (p: string) => fs.rmSync(path.join(p, "SKILL.md"))],
  ] as const) {
    test(`marked copy with a change (${label}) is refused with LO-305 and kept`, async () => {
      const t = setup();
      const r = await linkSkill("lo-a", t.skill, t.skills, t.os, { ...linksDeps, symlink: async () => { throw err("EPERM"); } });
      edit(r.path);
      const before = fs.readdirSync(r.path).sort();
      expect(await code(unlinkSkill("lo-a", t.skills, t.os))).toBe("LO-305");
      expect(fs.readdirSync(r.path).sort()).toEqual(before);
    });
  }

  test("user skill folder, mismatched marker, bad marker refused and intact", async () => {
    const t = setup();
    const mk = (n: string, marker?: string) => {
      const p = path.join(t.skills, n);
      fs.mkdirSync(p, { recursive: true });
      fs.writeFileSync(path.join(p, "SKILL.md"), "mine");
      if (marker !== undefined) fs.writeFileSync(path.join(p, MARKER), marker);
      return p;
    };
    for (const p of [mk("lo-mine"), mk("lo-x", '{"id":"lo-y"}'), mk("lo-z", "not json")]) {
      expect(await code(unlinkSkill(path.basename(p), t.skills, t.os))).toBe("LO-504");
      expect(fs.readFileSync(path.join(p, "SKILL.md"), "utf8")).toBe("mine");
    }
  });

  test("bad basename refused before lstat, missing path is a no-op", async () => {
    const t = setup();
    const deps: LinksDeps = { ...linksDeps, lstat: (async () => { throw new Error("lstat called"); }) as LinksDeps["lstat"] };
    expect(await code(unlinkSkill("other", t.skills, t.os, deps))).toBe("LO-101");
    expect(await code(unlinkSkill("lo-none", t.skills, t.os))).toBe("ok");
  });

  // WR-05: a lo-* link the user made into their own files is not loadout's to remove.
  test("a link that points outside the library is refused and kept", async () => {
    const t = setup();
    const dot = path.join(t.d, "dotfiles", "skill");
    fs.mkdirSync(dot, { recursive: true });
    fs.writeFileSync(path.join(dot, "SKILL.md"), "mine");
    fs.mkdirSync(t.skills);
    const p = path.join(t.skills, "lo-dot");
    fs.symlinkSync(dot, p);
    expect(await code(unlinkSkill("lo-dot", t.skills, t.os))).toBe("LO-504");
    expect(fs.lstatSync(p).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(path.join(dot, "SKILL.md"), "utf8")).toBe("mine");
  });

  // WR-06: a marked copy reached through a non-canonical skills path (here a linked folder) is a copy, not a junction.
  test("win32: marked copy under a non-canonical skills path is removed as a copy", async () => {
    const t = setup();
    await linkSkill("lo-a", t.skill, t.skills, t.os, { ...linksDeps, symlink: async () => { throw err("EPERM"); } });
    const alias = path.join(t.d, "skills-alias");
    fs.symlinkSync(t.skills, alias);
    const calls: string[] = [];
    const deps: LinksDeps = {
      ...linksDeps,
      platform: "win32",
      unlink: (async () => void calls.push("unlink")) as LinksDeps["unlink"],
      rm: (async (...a: Parameters<LinksDeps["rm"]>) => (calls.push("rm"), linksDeps.rm(...a))) as LinksDeps["rm"],
    };
    await unlinkSkill("lo-a", alias, t.os, deps);
    expect(calls).toEqual(["rm"]);
    expect(fs.existsSync(path.join(t.skills, "lo-a"))).toBe(false);
  });

  test("win32 junction removed with unlink, never rm", async () => {
    const t = setup();
    const calls: string[] = [];
    const p = path.join(t.skills, "lo-j");
    fs.mkdirSync(p, { recursive: true });
    const deps: LinksDeps = {
      ...linksDeps,
      platform: "win32",
      realpath: (async (q: string) => (q === p ? t.skill : linksDeps.realpath(q))) as unknown as LinksDeps["realpath"],
      unlink: (async () => void calls.push("unlink")) as LinksDeps["unlink"],
      rm: (async () => void calls.push("rm")) as LinksDeps["rm"],
    };
    await unlinkSkill("lo-j", t.skills, t.os, deps);
    expect(calls).toEqual(["unlink"]);
  });
});

describe("treeHash", () => {
  test("stable, content-sensitive, ignores marker", async () => {
    const t = setup();
    const a = await treeHash(t.skill);
    expect(await treeHash(t.skill)).toBe(a);
    fs.writeFileSync(path.join(t.skill, MARKER), "{}");
    expect(await treeHash(t.skill)).toBe(a);
    fs.writeFileSync(path.join(t.skill, MARKER), '{"a":1}');
    expect(await treeHash(t.skill)).toBe(a);
    fs.writeFileSync(path.join(t.skill, "SKILL.md"), "hellp");
    expect(await treeHash(t.skill)).not.toBe(a);
  });

  test("a marker-named file below the root counts (only the root marker is ignored)", async () => {
    const t = setup();
    const a = await treeHash(t.skill);
    fs.mkdirSync(path.join(t.skill, "sub"));
    fs.writeFileSync(path.join(t.skill, "sub", MARKER), "{}");
    expect(await treeHash(t.skill)).not.toBe(a);
  });

  test("an added link changes the hash (WR-07)", async () => {
    const t = setup();
    const a = await treeHash(t.skill);
    fs.symlinkSync(path.join(t.d, "nowhere"), path.join(t.skill, "x"));
    expect(await treeHash(t.skill)).not.toBe(a);
  });
});
