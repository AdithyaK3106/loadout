import { mkdir } from "node:fs/promises";
import path from "node:path";
import { LoadoutError } from "../../../src/platform/errors";
import { readJsonWithBak, writeJsonAtomic } from "../../../src/platform/fsx";

export type Verdict = "go" | "no-go";
export type SpikeResult = Verdict | "flaky";

export interface LedgerEntry {
  spike: string;
  os: NodeJS.Platform;
  arch: string;
  claudeCode: string;
  bun: string;
  date: string;
  result: SpikeResult;
  runs: Verdict[];
  numbers: Record<string, unknown>;
  fixtures: string[];
  fallback: string | null;
  notes: string[];
  pending: string[];
  /** D-02: set when the Linux result applies to every OS. */
  osIndependent?: string;
}

export interface Ledger {
  version: 1;
  entries: LedgerEntry[];
}

const LABELS: [NodeJS.Platform, string][] = [
  ["linux", "Linux"],
  ["darwin", "macOS"],
  ["win32", "Windows"],
];

// D-05 per key: a key absent from some run is flaky.
export function aggregateByKey(runs: Record<string, Verdict>[]): Record<string, SpikeResult> {
  const out: Record<string, SpikeResult> = {};
  for (const k of new Set(runs.flatMap((r) => Object.keys(r)))) {
    const vals = runs.filter((r) => k in r).map((r) => r[k]!);
    out[k] = vals.length < runs.length ? "flaky" : aggregate(vals);
  }
  return out;
}

// D-05: disagreement between runs is for the user to decide.
export function aggregate(runs: Verdict[]): SpikeResult {
  if (runs.length === 0) throw new Error("aggregate: no runs");
  return runs.every((r) => r === runs[0]) ? runs[0]! : "flaky";
}

const isStr = (v: unknown) => typeof v === "string";

export async function readLedger(file: string): Promise<{ ledger: Ledger; recovered: boolean }> {
  const r = await readJsonWithBak<unknown>(file);
  if (!r) return { ledger: { version: 1, entries: [] }, recovered: false };
  const v = r.value as Partial<Ledger> | null;
  const ok =
    typeof v === "object" &&
    v !== null &&
    v.version === 1 &&
    Array.isArray(v.entries) &&
    v.entries.every((e) => e && isStr(e.spike) && isStr(e.os) && isStr(e.arch) && isStr(e.claudeCode));
  if (!ok) throw new LoadoutError("LO-502", `invalid ledger ${file}`, { path: file });
  return { ledger: v as Ledger, recovered: r.recovered };
}

export async function upsertEntry(
  file: string,
  entry: Omit<LedgerEntry, "pending">,
): Promise<{ recovered: boolean }> {
  const { ledger, recovered } = await readLedger(file);
  // D-06: one entry per (spike, os, arch, claudeCode); a re-run replaces it.
  const entries = ledger.entries.filter(
    (e) => !(e.spike === entry.spike && e.os === entry.os && e.arch === entry.arch && e.claudeCode === entry.claudeCode),
  );
  entries.push({ ...entry, pending: [] });
  // D-06: each Claude Code version is verified on every OS on its own.
  const same = (e: LedgerEntry) => e.spike === entry.spike && e.claudeCode === entry.claudeCode;
  const have = new Set(entries.filter(same).map((e) => e.os));
  // D-15: one flagged entry clears the whole (spike, claudeCode) group.
  const indep = entries.some((e) => same(e) && e.osIndependent);
  const pending = indep ? [] : LABELS.filter(([p]) => !have.has(p)).map(([, l]) => l);
  for (const e of entries) if (same(e)) e.pending = pending;
  await mkdir(path.dirname(file), { recursive: true });
  await writeJsonAtomic(file, { version: 1, entries } satisfies Ledger);
  return { recovered };
}
