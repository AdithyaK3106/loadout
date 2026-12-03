import { existsSync } from "node:fs";
import { chmod, mkdir, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";

// Copies the part of this private repo that may be published into a checkout of the public one
// (docs/RELEASING.md). Allowlist: a new file stays private until it is listed here.
export const ALLOW: readonly string[] = [".github/", "assets/", "docs/", "evals/", "registry/", "scripts/", "src/", "test/", "package.json", "bun.lock", "tsconfig.json", "README.md", "CONTRIBUTING.md", "LICENSE", "THIRD_PARTY_NOTICES.md", ".gitignore", ".gitattributes"];
export const DENY: readonly string[] = ["docs/superpowers/", "docs/ingest-manifest.yaml", "docs/agents/", "docs/NIGHT-DECISIONS.md", "docs/NIGHT-QUESTIONS.md", "docs/NIGHT-SUMMARY.md", "docs/REVIEW-2026-12-02.md"];
// Marks a folder this script filled, so it never empties some other git checkout.
const MARKER = ".loadout-public";

const listed = (list: readonly string[], path: string) => list.some((p) => (p.endsWith("/") ? path.startsWith(p) : path === p));
export const exportable = (path: string) => listed(ALLOW, path) && !listed(DENY, path);

export interface Private { replace: [string, string][]; forbid: (string | RegExp)[] }

function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(["git", ...args], { cwd });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString().trim()}`);
  return r.stdout.toString();
}

// The real path of a folder that may not exist yet.
async function real(path: string): Promise<string> {
  const abs = resolve(path);
  return existsSync(abs) ? realpath(abs) : join(await real(dirname(abs)), abs.slice(dirname(abs).length + 1));
}
const within = (child: string, parent: string) => child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);

async function emptyDest(src: string, dest: string, ours = false): Promise<void> {
  const [s, d] = [await real(src), await real(dest)];
  if (within(d, s) || within(s, d)) throw new Error(`refusing: ${dest} overlaps the source repo`);
  await mkdir(d, { recursive: true });
  const entries = await readdir(d);
  const bareClone = entries.length === 1 && entries[0] === ".git";
  if (!ours && entries.length && !bareClone && !(entries.includes(".git") && entries.includes(MARKER))) throw new Error(`refusing: ${dest} is not empty, a fresh clone or an earlier export`);
  for (const e of entries) if (e !== ".git") await rm(join(d, e), { recursive: true, force: true });
}

const found = (text: string, forbid: Private["forbid"]) => forbid.some((f) => (typeof f === "string" ? text.includes(Buffer.from(f).toString("latin1")) : f.test(text)));

export async function exportPublic(o: { src: string; dest: string; private: Private; author?: string }): Promise<{ files: number; leaks: string[] }> {
  const paths = git(o.src, "ls-files", "-z").split("\0").filter((p) => p && exportable(p));
  await emptyDest(o.src, o.dest);
  const replace = [...o.private.replace].sort((a, b) => b[0].length - a[0].length);
  const leaks: string[] = [];
  for (const path of paths) {
    let data: Buffer = await readFile(join(o.src, path));
    if (!data.includes(0)) {
      const text = data.toString("utf8");
      const clean = replace.reduce((t, [from, to]) => t.replaceAll(from, to), text);
      if (clean !== text) data = Buffer.from(clean);
    }
    if (found(Buffer.from(path).toString("latin1"), o.private.forbid)) leaks.push(`${path}: in the file name`);
    else if (found(data.toString("latin1"), o.private.forbid)) leaks.push(`${path}: in the content`);
    const to = join(o.dest, path);
    await mkdir(dirname(to), { recursive: true });
    await writeFile(to, data);
    await chmod(to, (await stat(join(o.src, path))).mode);
  }
  // With a leak, leave nothing a hurried `git add` could publish.
  if (leaks.length) await emptyDest(o.src, o.dest, true);
  else await writeFile(join(o.dest, MARKER), "Filled by scripts/export-public.ts. Changes made here are overwritten.\n");
  // Commits made in the clone must not pick up the global (personal) address.
  if (o.author && existsSync(join(o.dest, ".git"))) git(o.dest, "config", "--local", "user.email", o.author);
  return { files: paths.length, leaks };
}

// Long bodies only: the bare prefixes appear in loadout's own redaction code.
const KEYS = [/sk-ant-[A-Za-z0-9_-]{20,}/, /ghp_[A-Za-z0-9]{30,}/, /github_pat_[A-Za-z0-9_]{30,}/, /AKIA[0-9A-Z]{16}/, /BEGIN [A-Z ]*PRIVATE KEY-----\r?\n[A-Za-z0-9+/]{20,}/];

// Built at run time, so no private string is written in this file.
export function privateStrings(src: string): Private {
  const root = resolve(src);
  const replace: [string, string][] = [[root, "/work/loadout"], [dirname(root), "/work"], [homedir(), "/home/user"]];
  const emails = [...git(src, "log", "--format=%ae%n%ce").split("\n"), (() => { try { return git(src, "config", "user.email"); } catch { return ""; } })()].map((e) => e.trim()).filter((e) => e && !/noreply/.test(e));
  // shortcut: a folder directly under / ("/data") is not rewritten, to leave unrelated paths alone.
  const paths = replace.filter(([p]) => p.split(sep).filter(Boolean).length > 1);
  return { replace: paths, forbid: [...paths.map(([p]) => p), ...new Set(emails), ...KEYS] };
}

if (import.meta.main) {
  const [dest, flag, author] = process.argv.slice(2);
  if (!dest || flag !== "--author-email" || !author) throw new Error("usage: bun scripts/export-public.ts <dest> --author-email <address>");
  if (!author.endsWith("@users.noreply.github.com")) throw new Error("the public author address must be the GitHub noreply one");
  const src = join(import.meta.dir, "..");
  if (git(src, "status", "--porcelain", "--untracked-files=no").trim()) throw new Error("commit or stash your changes first");
  const r = await exportPublic({ src, dest, private: privateStrings(src), author });
  console.log(`${r.files} files exported to ${dest}`);
  if (r.leaks.length) {
    console.error(`private strings found, do not publish:\n${r.leaks.join("\n")}`);
    process.exit(1);
  }
}
