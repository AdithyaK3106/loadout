import { z } from "zod";
import { fallbackPlan } from "../planner/fallback";
import type { Lexicon } from "../lexicon";
import { decide } from "../smartskip";
import type { Registry } from "../types";

export const CaseSchema = z.object({ prompt: z.string().min(1), route: z.boolean(), expect: z.array(z.string()) });
export const CasesSchema = z.object({ version: z.literal(1), cases: z.array(CaseSchema).min(60) });
export type Case = z.infer<typeof CaseSchema>;

export interface Score { precision: number; recall: number; tp: number; fp: number; fn: number }

// Micro-averaged over routed cases: every picked id is a prediction, every expected id a target.
export function score(rows: { expect: string[]; picked: string[] }[]): Score {
  let tp = 0, fp = 0, fn = 0;
  for (const r of rows) {
    const want = new Set(r.expect);
    const got = new Set(r.picked);
    for (const g of got) want.has(g) ? tp++ : fp++;
    for (const w of want) if (!got.has(w)) fn++;
  }
  return { tp, fp, fn, precision: tp + fp ? tp / (tp + fp) : 1, recall: tp + fn ? tp / (tp + fn) : 1 };
}

export interface OfflineReport { skipAccuracy: number; skipWrong: string[]; fallback: Score; fallbackMisses: { prompt: string; expect: string[]; picked: string[] }[] }

// Free and deterministic: the smart-skip decision and the keyword fallback plan, per case.
export function evalOffline(cases: Case[], reg: Registry, lex: Lexicon): OfflineReport {
  const st = { vocab: [] as string[], cronPrompts: [] as string[] };
  const skipWrong: string[] = [];
  const rows: { expect: string[]; picked: string[] }[] = [];
  const misses: OfflineReport["fallbackMisses"] = [];
  for (const c of cases) {
    const d = decide(c.prompt, st, lex, reg.terms);
    if ((d.kind === "route") !== c.route) skipWrong.push(`${c.route ? "should route" : "should skip"}: ${c.prompt}`);
    if (!c.route) continue;
    const picked = fallbackPlan(c.prompt, reg).phases[0]!.items;
    rows.push({ expect: c.expect, picked });
    if (picked.length !== c.expect.length || picked.some((p) => !c.expect.includes(p))) misses.push({ prompt: c.prompt, expect: c.expect, picked });
  }
  return { skipAccuracy: 1 - skipWrong.length / cases.length, skipWrong, fallback: score(rows), fallbackMisses: misses };
}
