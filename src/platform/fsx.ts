import { LoadoutError } from "./errors";
import { randomBytes } from "node:crypto";
import { appendFile, open, readFile, realpath, rename, rm, stat } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";

export interface FsxDeps {
  platform: NodeJS.Platform;
  rename: (from: string, to: string) => Promise<void>;
  sleep: (ms: number) => Promise<void>;
}

export const fsxDeps: FsxDeps = {
  platform: process.platform,
  rename,
  sleep: (ms) => sleep(ms),
};

const RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const MAX_RETRIES = 10;

const errCode = (e: unknown) => (e as NodeJS.ErrnoException | undefined)?.code;

// Windows holds files open briefly (AV scanners, indexers): retry the rename with 10..200 ms backoff.
async function renameWithRetry(from: string, to: string, deps: FsxDeps): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      return await deps.rename(from, to);
    } catch (e) {
      if (deps.platform !== 'win32' || !RETRY_CODES.has(errCode(e) ?? "") || i >= MAX_RETRIES) throw e;
      await deps.sleep(Math.min(200, 10 * 2 ** i));
    }
  }
}

export async function writeFileAtomic(file: string, data: string, deps: FsxDeps = fsxDeps, newMode = 0o666): Promise<void> {
  // Write through symlinks (dotfile-managed settings.json): renaming over the link itself would replace it with a plain file.
  const target = await realpath(file).catch(() => file);
  // Keep the target's mode so a 0600 file never comes back 0644; umask can only narrow it further.
  // New files get newMode & ~umask (secrets pass 0o600). shortcut: Windows ACLs are not copied, the secrets file backend locks its dir ACL instead.
  const mode = await stat(target).then((s) => s.mode & 0o777, () => newMode);
  const tmp = `${target}.${randomBytes(6).toString("hex")}.tmp`;
  // Exclusive create (wx): anything already at that name (file or planted symlink) makes it fail.
  const fh = await open(tmp, 'wx', mode);
  try {
    try {
      await fh.writeFile(data);
      await fh.sync();
    } catch (e) {
      await fh.close().catch(() => {}); // keep the write error, not the close error
      throw e;
    }
    await fh.close();
    // shortcut: no parent-directory fsync (rename may be lost on power failure on some POSIX filesystems), add it if a state file is ever seen reverting
    await renameWithRetry(tmp, target, deps);
  } catch (e) {
    // A failing cleanup (Windows AV still holding the tmp) must not hide the original error.
    await rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
}

export async function writeJsonAtomic(file: string, value: unknown, deps: FsxDeps = fsxDeps): Promise<void> {
  // JSON.stringify gives undefined (not text) for undefined/functions: check before rotating .bak.
  const text = JSON.stringify(value, null, 2);
  if (text === undefined) throw new TypeError(`writeJsonAtomic: value for ${file} is not JSON-serializable`);
  // Only a parseable main becomes the .bak: a corrupt main must never replace the last good copy.
  // One read feeds both the check and the .bak, and the .bak is written atomically too.
  const prev = await readFile(file, "utf8").catch(() => undefined);
  if (prev !== undefined && (() => { try { return JSON.parse(prev), true; } catch { return false; } })()) await writeFileAtomic(`${file}.bak`, prev, deps, (await stat(file)).mode & 0o777); // a new .bak takes the main file's mode
  await writeFileAtomic(file, `${text}\n`, deps);
}

async function tryRead<T>(file: string): Promise<{ ok: true; value: T } | { ok: false; existed: boolean }> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (e) {
    if (errCode(e) === "ENOENT") return { ok: false, existed: false };
    throw e;
  }
  try {
    return { ok: true, value: JSON.parse(text) as T };
  } catch (e) {
    if (e instanceof SyntaxError) return { ok: false, existed: true };
    throw e;
  }
}

// recovered: true is the caller's cue to log LO-502; helpers never log (D-13).
export async function readJsonWithBak<T = unknown>(file: string): Promise<{ value: T; recovered: boolean } | undefined> {
  const main = await tryRead<T>(file);
  if (main.ok) return { value: main.value, recovered: false };
  const bak = await tryRead<T>(`${file}.bak`);
  if (bak.ok) return { value: bak.value, recovered: true };
  if (!main.existed && !bak.existed) return undefined;
  throw new LoadoutError('LO-502', `no readable copy of ${file}`, { path: file });
}

// shortcut: no fsync or lock; each line is one O_APPEND write, add a lock if lines from parallel writers ever interleave
export async function appendLine(file: string, line: string): Promise<void> {
  await appendFile(file, `${line}\n`, "utf8");
}
