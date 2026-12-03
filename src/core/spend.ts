import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { readJsonWithBak, writeJsonAtomic } from "../platform/fsx";
import { withLock } from "../platform/locks";

// SIMPLIFY §8: one ledger per calendar month (local clock), apart from events, which are pruned.
// `agents`: what each subagent has been charged so far, so a transcript read twice is not paid twice.
export interface Ledger { scout: number; workers: number; ignore: boolean; told?: number; agents?: Record<string, number> }

export const monthKey = (now = Date.now()) => {
  const d = new Date(now);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
};
export const ledgerFile = (home: string, now = Date.now()) => join(home, `spend-${monthKey(now)}.json`);

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);

export async function readLedger(home: string, now = Date.now()): Promise<Ledger> {
  const v = (await readJsonWithBak<Partial<Ledger>>(ledgerFile(home, now)).catch(() => undefined))?.value;
  return { scout: num(v?.scout), workers: num(v?.workers), ignore: v?.ignore === true, ...(typeof v?.told === "number" ? { told: v.told } : {}), ...(v?.agents && typeof v.agents === "object" ? { agents: v.agents } : {}) };
}

export async function changeLedger(home: string, fn: (l: Ledger) => void, now = Date.now()): Promise<Ledger> {
  await mkdir(home, { recursive: true });
  return withLock(ledgerFile(home, now), "spend", async () => {
    const l = await readLedger(home, now);
    fn(l);
    await writeJsonAtomic(ledgerFile(home, now), l);
    return l;
  });
}

export const addSpend = (home: string, kind: "scout" | "workers", usd: number, now = Date.now()) =>
  Number.isFinite(usd) && usd > 0 ? changeLedger(home, (l) => void (l[kind] = Math.round((l[kind] + usd) * 1e6) / 1e6), now) : readLedger(home, now);

export const setIgnore = (home: string, ignore: boolean, now = Date.now()) => changeLedger(home, (l) => void (l.ignore = ignore), now);

export function capState(l: Ledger, cap: number | "none"): { spent: number; cap: number | "none"; hit: boolean } {
  const spent = Math.round((l.scout + l.workers) * 1e6) / 1e6;
  return { spent, cap, hit: cap !== "none" && !l.ignore && spent >= cap };
}

// Dollars per million tokens (first-party list prices, 2026-11). A model not listed is costed as opus, the dearest here.
const PRICES: Record<string, { input: number; output: number; read: number; write: number }> = {
  "haiku-4": { input: 1, output: 5, read: 0.1, write: 1.25 },
  "sonnet-4": { input: 3, output: 15, read: 0.3, write: 3.75 },
  "opus-4": { input: 5, output: 25, read: 0.5, write: 6.25 },
  haiku: { input: 0.1, output: 0.5, read: 0.01, write: 0.125 },
  sonnet: { input: 2, output: 10, read: 0.1, write: 2.5 },
  opus: { input: 4, output: 20, read: 0.2, write: 5 },
};

export interface Tokens { input: number; output: number; cache_read: number; cache_creation: number }
export function estimateUsd(model: string, u: Tokens): number {
  const p = PRICES[["haiku-4", "sonnet-4", "opus-4", "haiku", "sonnet"].find((m) => model.includes(m)) ?? "opus"]!;
  return (num(u.input) * p.input + num(u.output) * p.output + num(u.cache_read) * p.read + num(u.cache_creation) * p.write) / 1e6;
}

// A rough size of one phase, for the plan card's estimate.
const PHASE: Tokens = { input: 20_000, output: 8_000, cache_read: 200_000, cache_creation: 40_000 };
export const estimatePhases = (models: string[]) => models.reduce((a, m) => a + estimateUsd(m, PHASE), 0);

// A subagent's cost from its own transcript: one line per streamed block, so the last usage of each message counts.
export function transcriptUsd(jsonl: string): number {
  const last = new Map<string, number>();
  for (const [n, line] of jsonl.split("\n").entries()) {
    try {
      const m = (JSON.parse(line) as { message?: { id?: string; model?: string; usage?: Record<string, number> } }).message;
      if (!m?.usage || !m.model) continue;
      const u = m.usage;
      last.set(m.id ?? String(n), estimateUsd(m.model, { input: u.input_tokens ?? 0, output: u.output_tokens ?? 0, cache_read: u.cache_read_input_tokens ?? 0, cache_creation: u.cache_creation_input_tokens ?? 0 }));
    } catch {}
  }
  return [...last.values()].reduce((a, b) => a + b, 0);
}

export async function chargeAgent(home: string, agentId: string, kind: "scout" | "workers", usd: number, now = Date.now()): Promise<number> {
  let added = 0;
  if (Number.isFinite(usd) && usd > 0)
    await changeLedger(home, (l) => {
      const before = l.agents?.[agentId] ?? 0;
      added = Math.max(0, usd - before);
      l[kind] = Math.round((l[kind] + added) * 1e6) / 1e6;
      l.agents = { ...l.agents, [agentId]: Math.max(usd, before) };
    }, now);
  return added;
}

// Said once per cap per month: a raised cap that is hit again is news again.
export const capLine = (spent: number, cap: number | "none") =>
  `[loadout] Routing is paused: spend this month is $${spent.toFixed(2)} of the $${cap} cap. Tell the user in plain words and offer: raise the cap (ask for the number, then run: loadout ai set spend_cap <number>), ignore the cap this month (loadout ai set ignore_spend_cap yes), stay paused until next month (the default if they do not answer), or remove the cap (loadout ai set spend_cap none). Ask once, then go on with the task.`;
