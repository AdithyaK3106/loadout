import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { compile, DIST, ENTRY, hostTarget, outName } from "../../../scripts/build";
import type { SpikeResult, Verdict } from "./ledger";
import type { Sandbox } from "./sandbox";

export interface RunContext { sb: Sandbox; probe: string; token: string; run: number }
export interface RunOutcome { verdict: Verdict; notes: string[]; numbers: Record<string, unknown> }
export interface Spike {
  id: string;
  prepare(): Promise<{ probe: string; numbers: Record<string, unknown> }>;
  runOnce(ctx: RunContext): Promise<RunOutcome>;
  summarize?(outcomes: RunOutcome[]): { result?: SpikeResult; numbers?: Record<string, unknown> };
  /** D-13: back up the real config keys before each run (S7 touches plugin state). */
  backupRealConfig?: boolean;
  /** ARCH 14 fallback text, written to the ledger when the result is not go. */
  fallback?: string;
  /** S13: makes no Claude call; the runner skips the token and pinned-binary checks. */
  noClaude?: boolean;
  /** D-02: the Linux result applies to every OS; text goes to the ledger. */
  osIndependent?: string;
}

export const OS_INDEPENDENT = "OS-independent (Claude Code behavior); Linux result applies (user decision 2026-11-15)";

/** Host-only probe build; Phase 3 spikes other than S11 need nothing more. */
export async function hostProbe(): Promise<string> {
  await mkdir(DIST, { recursive: true });
  const out = join(DIST, outName("probe", hostTarget()));
  await compile(ENTRY, out);
  return out;
}
