import { createHash, randomBytes } from "node:crypto";
import { cp, lstat, mkdir, readFile, readdir, realpath, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { LoadoutError } from "./errors";
import { type Os, realOs, resolvePaths } from "./paths";

export const LINK_NAME = /^lo-[a-z0-9-]{1,48}$/;
export const MARKER = ".loadout-link.json";

export interface LinksDeps {
  platform: NodeJS.Platform;
  symlink: typeof symlink;
  lstat: typeof lstat;
  realpath: typeof realpath;
  readdir: typeof readdir;
  readFile: typeof readFile;
  cp: typeof cp;
  rm: typeof rm;
  unlink: typeof unlink;
  mkdir: typeof mkdir;
  rename: typeof rename;
  writeFile: typeof writeFile;
}

export const linksDeps: LinksDeps = {
  platform: process.platform,
  symlink,
  lstat,
  realpath,
  readdir,
  readFile,
  cp,
  rm,
  unlink,
  mkdir,
  rename,
  writeFile,
};

const errCode = (e: unknown) => (e as NodeJS.ErrnoException | undefined)?.code;
// Errors that mean "this filesystem or OS cannot make the link"; anything else (EEXIST above all) must not fall back to a copy.
const NO_LINK = new Set(["EPERM", "ENOTSUP", "EINVAL", "ENOSYS", "EXDEV"]);

const library = (os: Os, deps: LinksDeps) => deps.realpath(join(resolvePaths(os).home, "library"));
// Strictly inside lib (lib itself and library-evil siblings are outside); both paths already resolved.
function inside(lib: string, p: string): boolean {
  const rel = relative(lib, p);
  return !(rel === "" || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel));
}

// Every entry under dir except folders, as sorted "/"-joined relative paths with their lstat.
async function entries(dir: string, deps: LinksDeps) {
  const out: { rel: string; st: Awaited<ReturnType<typeof lstat>> }[] = [];
  for (const n of (await deps.readdir(dir, { recursive: true })) as string[]) {
    const st = await deps.lstat(join(dir, n));
    if (!st.isDirectory()) out.push({ rel: n.split(sep).join("/"), st });
  }
  return out.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
}

export async function treeHash(dir: string, deps: LinksDeps = linksDeps): Promise<string> {
  const h = createHash("sha256");
  for (const { rel, st } of (await entries(dir, deps)).filter((x) => x.rel !== MARKER)) {
    // WR-07: links count too (by type), so adding one to a copy changes the hash.
    h.update(rel).update("\0").update(st.isFile() ? "f" : "l").update(st.isFile() ? await deps.readFile(join(dir, ...rel.split("/"))) : "").update("\0");
  }
  return h.digest("hex");
}

export async function linkSkill(
  id: string,
  target: string,
  skillsDir: string,
  os: Os = realOs(),
  deps: LinksDeps = linksDeps,
): Promise<{ path: string; method: "symlink" | "junction" | "copy" }> {
  if (!LINK_NAME.test(id)) throw new LoadoutError("LO-101", `invalid skill name ${id}`, { id });
  let lib: string;
  let real: string;
  try {
    lib = await library(os, deps);
    real = await deps.realpath(target);
  } catch (e) {
    throw new LoadoutError("LO-504", `cannot resolve library or target: ${errCode(e)}`, { id, target });
  }
  if (!inside(lib, real)) {
    throw new LoadoutError("LO-504", `target ${real} is outside the library`, { id, target: real });
  }
  // WR-07: realpath vets only the top folder; a link inside it could point anywhere (~/.ssh), and Claude Code reads through it.
  const link = (await entries(real, deps)).find((x) => x.st.isSymbolicLink());
  if (link) throw new LoadoutError("LO-504", `target ${real} contains a link: ${link.rel}`, { id, target: real });
  const dst = join(skillsDir, id);
  const exists = () => new LoadoutError("LO-504", `destination exists: ${dst}`, { id, path: dst });
  if (await deps.lstat(dst).then(() => true, () => false)) throw exists();
  await deps.mkdir(skillsDir, { recursive: true });
  // symlink is an exclusive create: anything that appeared at dst since the check fails it with EEXIST.
  try {
    const win = deps.platform === "win32";
    await deps.symlink(real, dst, win ? "junction" : "dir");
    return { path: dst, method: win ? "junction" : "symlink" };
  } catch (e) {
    if (errCode(e) === "EEXIST") throw exists();
    if (!NO_LINK.has(errCode(e) ?? "")) throw e;
  }
  // Copy into a private staging folder, then rename it into place; rollback touches only the staging folder.
  // shortcut: on POSIX rename replaces an EMPTY folder created at dst after the lstat check (no data in it); a non-empty folder, file or link fails it
  const tmp = join(skillsDir, `.${id}.${randomBytes(4).toString("hex")}.tmp`);
  let placing = false;
  try {
    // Library content is untrusted: symlinks are never copied, so nothing in the copy points outside it.
    await deps.cp(real, tmp, { recursive: true, errorOnExist: true, force: false, filter: async (s) => !(await deps.lstat(s)).isSymbolicLink() });
    const m = join(tmp, MARKER);
    await deps.rm(m, { force: true }); // a library file of that name must not stand in for loadout's marker
    await deps.writeFile(m, JSON.stringify({ id, hash: await treeHash(tmp, deps), src: real }), { flag: "wx" }); // wx never follows a link
    placing = true;
    await deps.rename(tmp, dst);
  } catch (e) {
    await deps.rm(tmp, { recursive: true, force: true }).catch(() => {});
    // Windows reports a rename onto an existing entry as EPERM/EACCES; only an entry actually at dst makes it a clash.
    const clash =
      ["EEXIST", "ENOTEMPTY", "ENOTDIR"].includes(errCode(e) ?? "") ||
      (deps.platform === "win32" && ["EPERM", "EACCES"].includes(errCode(e) ?? "") && (await deps.lstat(dst).then(() => true, () => false)));
    if (placing && clash) throw exists();
    throw e; // OS errors (ENOSPC, EACCES) propagate unchanged; callers fail open on them (ARCH §6.9)
  }
  return { path: dst, method: "copy" };
}

export async function unlinkSkill(id: string, skillsDir: string, os: Os = realOs(), deps: LinksDeps = linksDeps): Promise<void> {
  if (!LINK_NAME.test(id)) throw new LoadoutError("LO-101", `invalid skill name ${id}`, { id });
  const path = join(skillsDir, id);
  let st;
  try {
    st = await deps.lstat(path);
  } catch (e) {
    if (errCode(e) === "ENOENT") return;
    throw e;
  }
  // Junction detection by realpath (A2: lstat may not report a symlink for a junction) held in Phase 7: the real-junction tests pass on windows-latest CI (07-08 criterion 1). A copy flagged as a junction is refused, which is the safe side.
  // WR-06: compare with the resolved parent, so an 8.3 name, drive-letter case or a linked ~/.claude does not look like a junction.
  const junction = deps.platform === "win32" && st.isDirectory() && (await deps.realpath(path)) !== join(await deps.realpath(skillsDir), id);
  if (st.isSymbolicLink() || junction) {
    // WR-05: only a link into the library is loadout's; a user's own lo-* link (say into a dotfiles repo) stays.
    // shortcut: a dangling link cannot be resolved and is refused; add a readlink check if library removals leave such links behind
    const ours = await Promise.all([library(os, deps), deps.realpath(path)]).then(([lib, t]) => inside(lib, t), () => false);
    if (!ours) throw new LoadoutError("LO-504", `refusing to remove ${path}: the link does not point into the library`, { path });
    return deps.unlink(path); // removes the link only, never the target
  }
  if (st.isDirectory()) {
    const marker = await deps
      .readFile(join(path, MARKER), "utf8")
      .then((s) => JSON.parse(s) as { id?: unknown; hash?: unknown } | null)
      .catch(() => undefined);
    if (marker?.id === id) {
      // WR-04: a copy the user edited is theirs now; the caller must ask before it goes.
      if (marker.hash !== (await treeHash(path, deps))) throw new LoadoutError("LO-305", `refusing to remove ${path}: the copy was changed after loadout made it`, { path });
      return deps.rm(path, { recursive: true, force: true });
    }
  }
  throw new LoadoutError("LO-504", `refusing to remove ${path}: not a loadout link or marked copy`, { path });
}

// Sets (or adds) `name:` in the leading frontmatter block; a file without frontmatter gets one.
export function withName(text: string, name: string): string {
  const m = /^---\r?\n([\s\S]*?)\r?\n---(\r?\n|$)/.exec(text);
  if (!m) return `---\nname: ${name}\n---\n${text}`;
  const fm = /^name:.*$/m.test(m[1]!) ? m[1]!.replace(/^name:.*$/m, `name: ${name}`) : `name: ${name}\n${m[1]}`;
  return `---\n${fm}\n---${m[2]}${text.slice(m[0].length)}`;
}

const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

// Agents are single .md files, so they are copied (a file symlink needs privileges on Windows). Exclusive create; an identical file already at dst is adopted.
export async function placeAgent(
  id: string,
  src: string,
  agentsDir: string,
  os: Os = realOs(),
  deps: LinksDeps = linksDeps,
): Promise<{ path: string; sha: string }> {
  if (!LINK_NAME.test(id)) throw new LoadoutError("LO-101", `invalid agent name ${id}`, { id });
  let real: string;
  try {
    real = await deps.realpath(src);
    if (!inside(await library(os, deps), real) || !(await deps.lstat(real)).isFile()) throw new Error("not a library file");
  } catch (e) {
    throw new LoadoutError("LO-504", `cannot use agent source ${src}: ${e instanceof Error ? e.message : errCode(e)}`, { id, src });
  }
  // Claude Code names an agent by its frontmatter `name`, so it must equal the file's link name.
  return writeAgent(id, withName((await deps.readFile(real)).toString("utf8"), id), agentsDir, deps);
}

// Writes generated or copied agent text at <agentsDir>/<id>.md: exclusive create, atomic rename, an identical file already there is adopted.
export async function writeAgent(id: string, body: string, agentsDir: string, deps: LinksDeps = linksDeps): Promise<{ path: string; sha: string }> {
  if (!LINK_NAME.test(id)) throw new LoadoutError("LO-101", `invalid agent name ${id}`, { id });
  const dst = join(agentsDir, `${id}.md`);
  await deps.mkdir(agentsDir, { recursive: true });
  const same = () => deps.lstat(dst).then(async (st) => st.isFile() && sha(await deps.readFile(dst)) === sha(body), () => false);
  if (await deps.lstat(dst).then(() => true, () => false)) {
    if (await same()) return { path: dst, sha: sha(body) };
    throw new LoadoutError("LO-504", `destination exists: ${dst}`, { id, path: dst });
  }
  // Write a private temp file, then rename, so a crash never leaves a half-written agent at dst.
  // shortcut: rename replaces a file that appeared at dst after the check above; same window as the skill copy path.
  const tmp = join(agentsDir, `.${id}.${randomBytes(4).toString("hex")}.tmp`);
  try {
    await deps.writeFile(tmp, body, { flag: "wx" });
    await deps.rename(tmp, dst);
  } catch (e) {
    await deps.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
  return { path: dst, sha: sha(body) };
}

// Removes the file only if it is still byte-for-byte what placeAgent wrote.
export async function removeAgent(id: string, agentsDir: string, expected: string, deps: LinksDeps = linksDeps): Promise<void> {
  if (!LINK_NAME.test(id)) throw new LoadoutError("LO-101", `invalid agent name ${id}`, { id });
  const path = join(agentsDir, `${id}.md`);
  let st;
  try {
    st = await deps.lstat(path);
  } catch (e) {
    if (errCode(e) === "ENOENT") return;
    throw e;
  }
  if (!st.isFile() || sha(await deps.readFile(path)) !== expected) {
    throw new LoadoutError("LO-305", `refusing to remove ${path}: the file was changed after loadout made it`, { path });
  }
  await deps.unlink(path);
}
