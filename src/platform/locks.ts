import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleepReal } from "node:timers/promises";
import { LoadoutError } from "./errors";

export interface LockDeps {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  isAlive: (pid: number) => boolean;
}

export const lockDeps: LockDeps = {
  now: Date.now,
  sleep: (ms) => sleepReal(ms),
  isAlive: (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      // EPERM: the process exists but belongs to someone else
      return (err as NodeJS.ErrnoException).code !== "ESRCH";
    }
  },
};

const STALE_MS = 30_000;
// shortcut: PID reuse (fast on Windows) or EPERM can make a dead owner look alive forever, so any hold this old is stale; holds are short state writes, raise it if a legit hold ever runs longer
const MAX_HOLD_MS = 10 * 60_000;
const BUDGET_MS = 2_000;
// Windows sharing violations (a contender has owner.json open, the old folder is still being deleted) mean "busy", not failure.
const WIN_BUSY = new Set(["EPERM", "EACCES", "EBUSY"]);
const winBusy = (e: unknown) => process.platform === "win32" && WIN_BUSY.has((e as NodeJS.ErrnoException).code ?? "");

type Verdict = { gone: true } | { gone: false; stale: boolean; pid?: number };

async function verdict(lockDir: string, deps: LockDeps): Promise<Verdict> {
  let owner: { pid: number; host: string; started: number } | undefined;
  try {
    owner = JSON.parse(await readFile(path.join(lockDir, "owner.json"), "utf8"));
  } catch {
    // missing or half-written owner.json: the gap between mkdir and the owner write
  }
  if (owner && typeof owner.started === "number") {
    const age = deps.now() - owner.started;
    // shortcut: a lock from another host is judged by age only (pid is meaningless there), upgrade if network homes need tighter locks
    const validPid = Number.isInteger(owner.pid) && owner.pid > 0;
    const dead = !validPid || owner.host !== os.hostname() || !deps.isAlive(owner.pid);
    return { gone: false, stale: (dead && age > STALE_MS) || age > MAX_HOLD_MS, pid: owner.pid };
  }
  try {
    const age = deps.now() - (await stat(lockDir)).mtimeMs;
    return { gone: false, stale: age > STALE_MS };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { gone: true };
    throw err;
  }
}

// Removes a stale lock. One reclaimer at a time (a second folder as its guard): without it a contender that judged the lock
// stale a moment ago renames away the one another has just taken (DOGFOOD #82). True: try to take the lock again now.
async function reclaim(lockDir: string, deps: LockDeps): Promise<boolean> {
  const guard = `${lockDir}.reclaim`;
  try {
    await mkdir(guard);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
      if (winBusy(err)) return false;
      throw err;
    }
    // a reclaimer that died holding the guard; it is only ever held for a few file calls
    const age = await stat(guard).then((s) => deps.now() - s.mtimeMs, () => 0);
    if (age > STALE_MS) await rm(guard, { recursive: true, force: true }).catch(() => {});
    return false;
  }
  try {
    const v = await verdict(lockDir, deps); // judged again under the guard
    if (v.gone) return true;
    if (!v.stale) return false;
    const aside = `${lockDir}.stale.${randomBytes(4).toString("hex")}`;
    const moved = await rename(lockDir, aside).then(
      () => true,
      (e) => {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return true; // already gone: retry mkdir
        if (winBusy(e)) return false;
        throw e;
      },
    );
    if (moved) await rm(aside, { recursive: true, force: true });
    return moved;
  } finally {
    await rm(guard, { recursive: true, force: true }).catch(() => {});
  }
}

export async function withLock<T>(
  file: string,
  purpose: string,
  fn: () => Promise<T>,
  deps: LockDeps = lockDeps,
): Promise<T> {
  const lockDir = `${file}.lock`;
  await mkdir(path.dirname(file), { recursive: true });
  const t0 = deps.now();
  for (;;) {
    try {
      await mkdir(lockDir);
    } catch (err) {
      let v: Verdict = { gone: false, stale: false };
      if ((err as NodeJS.ErrnoException).code === "EEXIST") {
        v = await verdict(lockDir, deps);
        if (v.gone) continue;
        if (v.stale && (await reclaim(lockDir, deps))) continue;
      } else if (!winBusy(err)) throw err;
      if (deps.now() - t0 >= BUDGET_MS) {
        throw new LoadoutError("LO-501", `lock held: ${lockDir}`, { path: lockDir, pid: v.pid });
      }
      await deps.sleep(10 + Math.random() * 40);
      continue;
    }
    const ownerFile = path.join(lockDir, "owner.json");
    const token = randomBytes(8).toString("hex");
    try {
      await writeFile(ownerFile, JSON.stringify({ pid: process.pid, host: os.hostname(), started: deps.now(), purpose, token }));
      return await fn();
    } finally {
      // Release only our own lock (it may have been reclaimed as stale); an unreadable owner.json is ours (failed owner write).
      const mine = await readFile(ownerFile, "utf8").then((t) => JSON.parse(t).token === token).catch(() => true);
      // A failed release must not replace fn's result or error.
      if (mine) await rm(lockDir, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
    }
  }
}
