import type { ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { realOs } from "../../../src/platform/paths";
import { claudeBin, live } from "./sandbox";
import { killTree, startProcess } from "../../../src/platform/spawn";

// Never add --bare: it skips hooks (RESEARCH).
export function baseArgs(model = "haiku", persist = false, maxUsd = 0.5): string[] {
  return ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--include-hook-events", ...(persist ? [] : ["--no-session-persistence"]), "--max-budget-usd", maxUsd.toFixed(2), "--model", model];
}

// WR-01: what is left of the runner's cost cap. Each session gets min($0.50, left) and is charged its cost when it ends.
export const budget = { usd: Infinity };

// total_cost_usd on a result event is the session's running total, so a session costs its largest value (CR-04).
export const sessionCost = (events: Record<string, unknown>[]): number =>
  events.reduce((m, e) => (e.type === "result" ? Math.max(m, Number(e.total_cost_usd ?? 0)) : m), 0);

// CR-02: no result event (timeout, kill, crash) or a non-finite total means the real spend is unknown, so charge the session's whole allowance.
export const sessionCharge = (events: Record<string, unknown>[], maxUsd: number): number => {
  const c = sessionCost(events);
  return events.some((e) => e.type === "result") && Number.isFinite(c) ? c : maxUsd;
};

export function userTurn(text: string): string {
  return JSON.stringify({ type: "user", message: { role: "user", content: text } }) + "\n";
}

export interface SessionDeps { start: typeof startProcess; kill: (pid: number) => Promise<void> }
export const sessionDeps: SessionDeps = { start: startProcess, kill: (pid) => killTree(pid) };

export interface SessionOptions { env: Record<string, string>; cwd: string; turns: string[]; args?: string[]; model?: string; timeoutMs?: number; holdUntil?: (events: Record<string, unknown>[]) => boolean; holdMs?: number; beforeTurn?: (i: number, events: Record<string, unknown>[]) => Promise<void> | void; persist?: boolean; maxUsd?: number }
export interface SessionResult { arrivals: number[]; sentAt: number[]; held: boolean | null; lines: string[]; events: Record<string, unknown>[]; results: Record<string, unknown>[]; stderr: string; timedOut: boolean; code: number | null }

export async function runSession(o: SessionOptions, deps: SessionDeps = sessionDeps): Promise<SessionResult> {
  const timeoutMs = o.timeoutMs ?? 120000;
  const maxUsd = Math.floor(Math.min(o.maxUsd ?? 0.5, budget.usd) * 100) / 100;
  if (!(maxUsd >= 0.01)) throw new Error(`harness: cost cap reached ($${budget.usd} left), session not started`); // NaN lands here too
  const child: ChildProcess = deps.start(claudeBin(), [...baseArgs(o.model, o.persist, maxUsd), ...(o.args ?? [])], { os: { ...realOs(), cwd: o.cwd }, env: o.env });
  const stop = async () => {
    if (child.pid !== undefined) await deps.kill(child.pid);
  };
  live.add(stop);
  const lines: string[] = [];
  const events: Record<string, unknown>[] = [];
  const results: Record<string, unknown>[] = [];
  const arrivals: number[] = [];
  const sentAt: number[] = [];
  let stderr = "";
  let closed = false;
  let code: number | null = null;
  let timedOut = false;
  let held: boolean | null = null;
  let wake = () => {};
  const poke = () => wake();
  child.stderr?.setEncoding("utf8").on("data", (d) => (stderr += d));
  child.stdin?.on("error", () => {}); // child may exit before reading
  // Without a listener an "error" event (spawn failure) is an uncaught exception that skips the runner's cleanup.
  let spawnError: Error | undefined;
  child.on("error", (e) => {
    spawnError = e;
    closed = true;
    poke();
  });
  child.on("close", (c) => {
    closed = true;
    code = c;
    poke();
  });
  createInterface({ input: child.stdout! }).on("line", (l) => {
    lines.push(l);
    try {
      const e = JSON.parse(l) as Record<string, unknown>;
      events.push(e);
      arrivals.push(performance.now());
      if (e.type === "result") results.push(e);
    } catch {} // non-JSON noise stays in lines only
    poke();
  });
  // Resolves true when cond holds, false on timeout.
  const until = (cond: () => boolean, ms = timeoutMs) =>
    new Promise<boolean>((resolve) => {
      const t = setTimeout(() => {
        wake = () => {};
        resolve(false);
      }, ms);
      const check = () => {
        if (cond()) {
          clearTimeout(t);
          wake = () => {};
          resolve(true);
        }
      };
      wake = check;
      check();
    });
  try {
    for (let i = 0; i < o.turns.length; i++) {
      await o.beforeTurn?.(i, events);
      // A turn whose background agent reports back yields two results, so wait for one after this send, not for the i-th.
      const base = results.length;
      child.stdin?.write(userTurn(o.turns[i]));
      sentAt.push(performance.now());
      if (!(await until(() => results.length > base || closed))) {
        timedOut = true;
        break;
      }
      if (closed) break;
    }
    if (!timedOut && !closed) {
      if (o.holdUntil) {
        const hold = o.holdUntil;
        await until(() => hold(events) || closed, o.holdMs ?? timeoutMs);
        held = hold(events);
      }
      child.stdin?.end();
      if (!(await until(() => closed))) timedOut = true;
    }
  } finally {
    live.delete(stop);
    if (!closed && child.pid !== undefined) await deps.kill(child.pid);
    // shortcut: a --continue session's total repeats the earlier session's, so it is charged twice; that errs on the safe side
    budget.usd -= sessionCharge(events, maxUsd);
  }
  if (spawnError) throw spawnError;
  return { arrivals, sentAt, held, lines, events, results, stderr, timedOut, code };
}
