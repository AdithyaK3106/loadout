import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type LockDeps, withLock } from "../../../src/platform/locks";

let dir: string;
let file: string;
let lockDir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "locks-"));
  file = path.join(dir, "sub", "state.json");
  lockDir = `${file}.lock`;
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function fake(isAlive: (pid: number) => boolean) {
  let t = Date.now();
  const sleeps: number[] = [];
  const deps: LockDeps = {
    now: () => t,
    sleep: async (ms) => {
      sleeps.push(ms);
      t += ms;
    },
    isAlive,
  };
  return { deps, sleeps, now: () => t };
}

function plant(owner: object | null, mtimeAgoMs?: number) {
  fs.mkdirSync(lockDir, { recursive: true });
  if (owner) fs.writeFileSync(path.join(lockDir, "owner.json"), JSON.stringify(owner));
  if (mtimeAgoMs !== undefined) {
    const d = new Date(Date.now() - mtimeAgoMs);
    fs.utimesSync(lockDir, d, d);
  }
}

const me = () => os.hostname();

describe("withLock core", () => {
  test("free lock: runs fn, writes owner.json, removes lock", async () => {
    const { deps } = fake(() => true);
    let owner: any;
    const r = await withLock(
      file,
      "p",
      async () => {
        owner = JSON.parse(fs.readFileSync(path.join(lockDir, "owner.json"), "utf8"));
        return 7;
      },
      deps,
    );
    expect(r).toBe(7);
    expect(owner).toMatchObject({ pid: process.pid, host: me(), purpose: "p" });
    expect(typeof owner.started).toBe("number");
    expect(fs.existsSync(lockDir)).toBe(false);
  });

  test("fn throws: error propagates, lock removed", async () => {
    const err = new Error("boom");
    await expect(
      withLock(file, "p", async () => {
        throw err;
      }),
    ).rejects.toBe(err);
    expect(fs.existsSync(lockDir)).toBe(false);
  });

  test("release keeps a lock re-owned by another holder", async () => {
    const other = { pid: 4242, host: me(), started: Date.now(), token: "theirs" };
    const r = await withLock(file, "p", async () => {
      fs.writeFileSync(path.join(lockDir, "owner.json"), JSON.stringify(other));
      return 7;
    });
    expect(r).toBe(7);
    expect(JSON.parse(fs.readFileSync(path.join(lockDir, "owner.json"), "utf8"))).toEqual(other);
  });

  test("live owner: LO-501 after >= 2000 ms with 10-50 ms sleeps", async () => {
    const f = fake(() => true);
    plant({ pid: 4242, host: me(), started: f.now() });
    const e: any = await withLock(file, "p", async () => 1, f.deps).catch((x) => x);
    expect(e).toMatchObject({ code: "LO-501", failOpen: true, context: { path: lockDir, pid: 4242 } });
    expect(f.sleeps.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(2000);
    for (const s of f.sleeps) {
      expect(s).toBeGreaterThanOrEqual(10);
      expect(s).toBeLessThanOrEqual(50);
    }
  });

  test("dead owner older than 30 s: reclaimed", async () => {
    const f = fake(() => false);
    plant({ pid: 4242, host: me(), started: f.now() - 31000 });
    expect(await withLock(file, "p", async () => "ok", f.deps)).toBe("ok");
  });

  test("live owner, old: not reclaimed", async () => {
    const f = fake(() => true);
    plant({ pid: 4242, host: me(), started: f.now() - 60000 });
    await expect(withLock(file, "p", async () => 1, f.deps)).rejects.toMatchObject({ code: "LO-501" });
  });

  test("live owner older than 10 min: reclaimed (PID reuse)", async () => {
    const f = fake(() => true);
    plant({ pid: 4242, host: me(), started: f.now() - 601_000 });
    expect(await withLock(file, "p", async () => "ok", f.deps)).toBe("ok");
  });

  test("non-integer pid counts as dead", async () => {
    const f = fake(() => true);
    plant({ pid: "x", host: me(), started: f.now() - 31000 });
    expect(await withLock(file, "p", async () => "ok", f.deps)).toBe("ok");
  });

  test("dead owner, fresh: not reclaimed", async () => {
    const f = fake(() => false);
    plant({ pid: 4242, host: me(), started: f.now() - 1000 });
    await expect(withLock(file, "p", async () => 1, f.deps)).rejects.toMatchObject({ code: "LO-501" });
  });

  test("no owner.json: fresh dir not reclaimed, 31 s old dir reclaimed", async () => {
    const f = fake(() => true);
    plant(null, 1000);
    await expect(withLock(file, "p", async () => 1, f.deps)).rejects.toMatchObject({ code: "LO-501" });
    fs.rmSync(lockDir, { recursive: true });
    plant(null, 31000);
    expect(await withLock(file, "p", async () => "ok", fake(() => true).deps)).toBe("ok");
  });

  test("other host: judged by age only", async () => {
    const f = fake(() => true);
    plant({ pid: 4242, host: "other-host", started: f.now() - 31000 });
    expect(await withLock(file, "p", async () => "ok", f.deps)).toBe("ok");
  });

  test("re-check before reclaim: re-owned lock is not renamed away", async () => {
    const f = fake(() => false);
    plant({ pid: 1, host: me(), started: f.now() - 31000 });
    let calls = 0;
    f.deps.isAlive = () => {
      if (calls++ === 0) {
        fs.writeFileSync(
          path.join(lockDir, "owner.json"),
          JSON.stringify({ pid: 4242, host: me(), started: f.now() }),
        );
      }
      return false;
    };
    await expect(withLock(file, "p", async () => 1, f.deps)).rejects.toMatchObject({
      code: "LO-501",
      context: { pid: 4242 },
    });
    expect(JSON.parse(fs.readFileSync(path.join(lockDir, "owner.json"), "utf8")).pid).toBe(4242);
  });

  test("two concurrent contenders on a stale lock both get it in turn", async () => {
    plant({ pid: 1, host: me(), started: Date.now() - 31000 });
    const real = (await import("../../../src/platform/locks")).lockDeps;
    const deps: LockDeps = { ...real, isAlive: () => false };
    let runs = 0;
    let inside = 0;
    let maxInside = 0;
    await Promise.all(
      [0, 1].map(() =>
        withLock(
          file,
          "p",
          async () => {
            runs++;
            maxInside = Math.max(maxInside, ++inside);
            await new Promise((r) => setTimeout(r, 20));
            inside--;
          },
          deps,
        ),
      ),
    );
    expect(runs).toBe(2);
    expect(maxInside).toBe(1);
    const left = fs.readdirSync(path.dirname(file)).filter((n) => n.includes(".lock"));
    expect(left).toEqual([]);
  });

  // DOGFOOD #82: reclaiming is exclusive, so a late contender cannot rename away the lock the first one just took.
  test("many contenders on a stale lock, many rounds: never two inside", async () => {
    const real = (await import("../../../src/platform/locks")).lockDeps;
    const deps: LockDeps = { ...real, isAlive: (pid) => pid !== 1 };
    let worst = 0;
    for (let round = 0; round < 150; round++) {
      plant({ pid: 1, host: me(), started: Date.now() - 31000 });
      let inside = 0;
      await Promise.all(Array.from({ length: 8 }, () => withLock(file, "p", async () => {
        worst = Math.max(worst, ++inside);
        await new Promise((r) => setTimeout(r, 1));
        inside--;
      }, deps)));
    }
    expect(worst).toBe(1);
  }, 60_000);
});

const fixture = path.resolve(import.meta.dir, "fixtures/hold-lock.ts");

async function spawnHolder(...args: string[]) {
  const child = Bun.spawn([process.execPath, fixture, file, ...args], { stdout: "pipe" });
  const reader = child.stdout.getReader();
  let out = "";
  while (!out.includes("ready")) {
    const { value, done } = await reader.read();
    if (done) throw new Error("holder exited before ready");
    out += new TextDecoder().decode(value);
  }
  return child;
}

describe("two processes", () => {
  test("holder keeps lock, contender fails open with LO-501 after ~2 s", async () => {
    const child = await spawnHolder();
    try {
      const t0 = Date.now();
      await expect(withLock(file, "t", async () => {})).rejects.toMatchObject({
        code: "LO-501",
        failOpen: true,
      });
      const elapsed = Date.now() - t0;
      expect(elapsed).toBeGreaterThan(1800);
      expect(elapsed).toBeLessThan(4000);
    } finally {
      child.kill();
    }
  }, 10000);

  test("short hold is waited out", async () => {
    const child = await spawnHolder("300");
    const t0 = Date.now();
    expect(await withLock(file, "t", async () => "got")).toBe("got");
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(await child.exited).toBe(0);
  }, 10000);
});
