import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { PassThrough } from "node:stream";
import { claudeBin, live } from "../../spikes/harness/sandbox";
import { baseArgs, budget, runSession, sessionCharge, sessionCost, userTurn, type SessionDeps } from "../../spikes/harness/session";
import { addCost, spentUsd } from "../../spikes/run";

const S11 = fs.readFileSync(new URL("./fixtures/stream-s11.jsonl", import.meta.url), "utf8").trimEnd().split("\n");

// onLine(n, child) runs after the nth stdin line; onEnd runs when stdin ends.
function fake(onLine: (n: number, c: any) => void, onEnd: (c: any) => void = (c) => c.emit("close", 0)) {
  const child: any = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.pid = 4242;
  child.exitCode = null;
  const stdin: string[] = [];
  let buf = "";
  child.stdin.on("data", (d: Buffer) => {
    buf += d.toString();
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      stdin.push(buf.slice(0, i + 1));
      buf = buf.slice(i + 1);
      onLine(stdin.length, child);
    }
  });
  child.stdin.on("end", () => onEnd(child));
  const startCalls: any[] = [];
  const killed: number[] = [];
  const deps: SessionDeps = {
    start: ((cmd: string, args: string[], opts: any) => {
      startCalls.push({ cmd, args, opts });
      return child;
    }) as any,
    kill: async (pid) => {
      killed.push(pid);
      child.emit("close", null);
    },
  };
  return { child, stdin, startCalls, killed, deps };
}
const emit = (c: any, lines: string[]) => lines.forEach((l) => c.stdout.write(l + "\n"));

describe("baseArgs and userTurn", () => {
  test("baseArgs", () => {
    expect(baseArgs()).toEqual(["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--include-hook-events", "--no-session-persistence", "--max-budget-usd", "0.50", "--model", "haiku"]);
    expect(baseArgs("claude-sonnet-4-5").slice(-2)).toEqual(["--model", "claude-sonnet-4-5"]);
    expect(baseArgs()).not.toContain("--bare");
  });
  test("persist drops only the no-persistence flag", () => {
    const a = baseArgs("haiku", true);
    expect(a).not.toContain("--no-session-persistence");
    expect(a).toEqual(baseArgs().filter((x) => x !== "--no-session-persistence"));
  });
  test("userTurn", () => {
    expect(userTurn("hi")).toBe(JSON.stringify({ type: "user", message: { role: "user", content: "hi" } }) + "\n");
  });
});

describe("runSession", () => {
  test("one turn", async () => {
    const f = fake((_n, c) => emit(c, S11));
    const env = { HOME: "/h" };
    const r = await runSession({ env, cwd: "/w", turns: ["go"], args: ["--x"], timeoutMs: 2000 }, f.deps);
    expect(r.events.length).toBe(5);
    expect(r.results.length).toBe(1);
    expect(f.stdin).toEqual([userTurn("go")]);
    expect(r.timedOut).toBe(false);
    expect(r.code).toBe(0);
    expect(f.startCalls[0].cmd).toBe(claudeBin());
    expect(f.startCalls[0].args).toEqual([...baseArgs(), "--x"]);
    expect(f.startCalls[0].opts.os.cwd).toBe("/w");
    expect(f.startCalls[0].opts.env).toBe(env);
  });
  test("second turn waits for first result", async () => {
    const order: string[] = [];
    const f = fake((n, c) => {
      order.push(`in${n}`);
      setTimeout(() => {
        order.push(`out${n}`);
        emit(c, [S11[4]]);
      }, 20);
    });
    const r = await runSession({ env: {}, cwd: "/w", turns: ["a", "b"], timeoutMs: 2000 }, f.deps);
    expect(order).toEqual(["in1", "out1", "in2", "out2"]);
    expect(r.results.length).toBe(2);
  });
  test("a turn with two results: the next turn still waits for its own result; maxUsd caps the session", async () => {
    let second = false;
    const f = fake((n, c) => {
      if (n === 1) emit(c, [S11[4], S11[4]]);
      else setTimeout(() => ((second = true), emit(c, [S11[4]])), 20);
    });
    const seen: number[] = [];
    const r = await runSession({ env: {}, cwd: "/w", turns: ["a", "b"], timeoutMs: 2000, maxUsd: 0.1, beforeTurn: async (_i, ev) => { await Bun.sleep(5); seen.push(ev.length); } }, f.deps);
    expect(second).toBe(true);
    expect(r.results.length).toBe(3);
    expect(seen).toEqual([0, 2]);
    expect(f.startCalls[0].args).toContain("0.10");
  });
  test("beforeTurn runs before each write, sentAt per turn, persist drops the flag", async () => {
    const order: string[] = [];
    const f = fake((n, c) => {
      order.push(`write:${n - 1}`);
      emit(c, [S11[4]]);
    });
    const r = await runSession({ env: {}, cwd: "/w", turns: ["a", "b"], timeoutMs: 2000, persist: true, beforeTurn: async (i) => void order.push(`before:${i}`) }, f.deps);
    expect(order).toEqual(["before:0", "write:0", "before:1", "write:1"]);
    expect(r.sentAt.length).toBe(2);
    expect(f.startCalls[0].args).not.toContain("--no-session-persistence");
  });
  test("registers a stop for the signal handler while running", async () => {
    let during = 0;
    const before = live.size;
    const f = fake((_n, c) => {
      during = live.size;
      emit(c, S11);
    });
    await runSession({ env: {}, cwd: "/w", turns: ["go"], timeoutMs: 2000 }, f.deps);
    expect(during).toBe(before + 1);
    expect(live.size).toBe(before);
  });
  test("timeout kills", async () => {
    const f = fake(() => {}, () => {});
    const r = await runSession({ env: {}, cwd: "/w", turns: ["a"], timeoutMs: 50 }, f.deps);
    expect(r.timedOut).toBe(true);
    expect(f.killed).toEqual([4242]);
  });
  test("non-json line kept in lines only", async () => {
    const f = fake((_n, c) => emit(c, ["warning: not json", S11[4]]));
    const r = await runSession({ env: {}, cwd: "/w", turns: ["a"], timeoutMs: 2000 }, f.deps);
    expect(r.lines).toContain("warning: not json");
    expect(r.events.length).toBe(1);
  });
  test("child error rejects instead of crashing", async () => {
    const f = fake((_n, c) => c.emit("error", new Error("spawn EACCES")));
    await expect(runSession({ env: {}, cwd: "/w", turns: ["a"], timeoutMs: 2000 }, f.deps)).rejects.toThrow("spawn EACCES");
  });
  test("close before result does not hang", async () => {
    const f = fake((_n, c) => c.emit("close", 1));
    const r = await runSession({ env: {}, cwd: "/w", turns: ["a"], timeoutMs: 2000 }, f.deps);
    expect(r.results).toEqual([]);
    expect(r.timedOut).toBe(false);
    expect(r.code).toBe(1);
  });
  test("arrivals align with events, held null", async () => {
    const f = fake((_n, c) => emit(c, S11));
    const r = await runSession({ env: {}, cwd: "/w", turns: ["go"], timeoutMs: 2000 }, f.deps);
    expect(r.arrivals.length).toBe(r.events.length);
    expect(r.arrivals.every((a, i) => i === 0 || a >= r.arrivals[i - 1]!)).toBe(true);
    expect(r.held).toBe(null);
  });
  const ups = (ev: Record<string, unknown>[]) => ev.filter((e) => e.subtype === "hook_started" && e.hook_event === "UserPromptSubmit").length >= 2;
  const upsLine = JSON.stringify({ type: "system", subtype: "hook_started", hook_event: "UserPromptSubmit" });
  test("hold keeps stdin open until predicate", async () => {
    let ended = false;
    const f = fake((_n, c) => {
      emit(c, [upsLine, S11[4]]);
      setTimeout(() => {
        expect(ended).toBe(false);
        emit(c, [upsLine]);
      }, 50);
    }, (c) => {
      ended = true;
      c.emit("close", 0);
    });
    const r = await runSession({ env: {}, cwd: "/w", turns: ["a"], timeoutMs: 2000, holdUntil: ups, holdMs: 1000 }, f.deps);
    expect(r.held).toBe(true);
    expect(r.timedOut).toBe(false);
  });
  test("hold timeout is not a session timeout", async () => {
    const f = fake((_n, c) => emit(c, [S11[4]]));
    const t0 = Date.now();
    const r = await runSession({ env: {}, cwd: "/w", turns: ["a"], timeoutMs: 2000, holdUntil: ups, holdMs: 100 }, f.deps);
    expect(r.held).toBe(false);
    expect(r.timedOut).toBe(false);
    expect(Date.now() - t0).toBeLessThan(1500);
  });
  test("close during hold does not hang", async () => {
    const f = fake((_n, c) => {
      emit(c, [S11[4]]);
      setTimeout(() => c.emit("close", 0), 20);
    });
    const r = await runSession({ env: {}, cwd: "/w", turns: ["a"], timeoutMs: 2000, holdUntil: ups, holdMs: 1000 }, f.deps);
    expect(r.held).toBe(false);
    expect(r.timedOut).toBe(false);
  });
});

describe("sessionCost", () => {
  test("cumulative totals: the max, not the sum; NaN propagates", () => {
    const r = (c: unknown) => ({ type: "result", total_cost_usd: c });
    expect(sessionCost([r(0.001), { type: "assistant" }, r(0.001), r(0.003)])).toBe(0.003);
    expect(sessionCost([{ type: "system" }])).toBe(0);
    expect(sessionCost([r(0.001), r("x")])).toBeNaN();
  });
});

describe("cost cap (WR-01)", () => {
  const result = (c: number) => JSON.stringify({ type: "result", total_cost_usd: c });
  test("each session gets min($0.50, left) and is charged its max total", async () => {
    const before = budget.usd;
    try {
      budget.usd = 0.3;
      const f = fake((_n, c) => emit(c, [result(0.1), result(0.12)]));
      await runSession({ env: {}, cwd: "/", turns: ["a"] }, f.deps);
      expect(f.startCalls[0].args.slice(f.startCalls[0].args.indexOf("--max-budget-usd"), -2)).toEqual(["--max-budget-usd", "0.30"]);
      expect(budget.usd).toBeCloseTo(0.18, 10);
      budget.usd = 2;
      const g = fake((_n, c) => emit(c, [result(0.01)]));
      await runSession({ env: {}, cwd: "/", turns: ["a"] }, g.deps);
      expect(g.startCalls[0].args).toContain("0.50");
    } finally {
      budget.usd = before;
    }
  });
  test("no session starts once the budget is spent or NaN", async () => {
    const before = budget.usd;
    try {
      for (const left of [0.004, 0, -1, NaN]) {
        budget.usd = left;
        const f = fake(() => {});
        await expect(runSession({ env: {}, cwd: "/", turns: ["a"] }, f.deps)).rejects.toThrow("harness: cost cap reached");
        expect(f.startCalls).toEqual([]);
      }
    } finally {
      budget.usd = before;
    }
  });
  test("CR-02: a session with no result, or a NaN total, is charged its whole allowance", async () => {
    const before = budget.usd;
    try {
      expect(sessionCharge([], 0.5)).toBe(0.5);
      expect(sessionCharge([{ type: "result", total_cost_usd: "x" }], 0.3)).toBe(0.3);
      expect(sessionCharge([{ type: "result", total_cost_usd: 0.02 }], 0.3)).toBe(0.02);
      budget.usd = 0.6;
      const f = fake(() => {}, () => {}); // never answers: times out, then is killed
      const r = await runSession({ env: {}, cwd: "/", turns: ["a"], timeoutMs: 30 }, f.deps);
      expect(r.timedOut).toBe(true);
      expect(budget.usd).toBeCloseTo(0.1, 10);
    } finally {
      budget.usd = before;
    }
  });
  test("CR-01: spentUsd reports the whole cap for a NaN or infinite left-over, never 0", () => {
    expect(spentUsd(0.5, 0.66)).toBeCloseTo(0.16, 10);
    expect(spentUsd(0.66, 0.66)).toBe(0);
    for (const bad of [NaN, Infinity, -Infinity]) expect(spentUsd(bad, 0.66)).toBe(0.66);
  });
  test("addCost: sums, checks the cap on every run, rejects non-finite costs", () => {
    expect(addCost(0.2, 0.3, 1, 1)).toBeCloseTo(0.5, 10);
    expect(addCost(0.2, undefined, 2, 1)).toBe(0.2);
    expect(() => addCost(0.9, 0.2, 3, 1)).toThrow("above $1"); // the last run is checked too
    for (const bad of [NaN, Infinity, "0.1", null]) expect(() => addCost(0, bad, 1, 1)).toThrow("not a finite number");
  });
});
