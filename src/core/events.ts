import { mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { appendLine } from "../platform/fsx";
import { SID_RE } from "./ids";

export type EventKind = "route" | "skip" | "scout_start" | "scout" | "plan" | "plan_invalid" | "fallback" | "activate" | "deactivate" | "tool" | "guard" | "request" | "override" | "gate" | "phase" | "run" | "approve" | "card" | "delegate" | "error";

export const SECRET = /\b(sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{16,}|xox[abp]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{12,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})/g;
export const BEARER = /\b(token|password|secret|api[_-]?key)\s*[:=]\s*\S+|\bBearer\s+[A-Za-z0-9._~+\/=-]{6,}/gi;

// Prompt text never gets here (callers pass hashes and counts); this is the second net.
export function redact(v: unknown, depth = 0): unknown {
  if (typeof v === "string") return v.replace(SECRET, "[redacted]").replace(BEARER, "[redacted]").slice(0, 200);
  if (depth > 3 || v === null || typeof v !== "object") return typeof v === "number" || typeof v === "boolean" || v === null ? v : undefined;
  if (Array.isArray(v)) return v.slice(0, 50).map((x) => redact(x, depth + 1));
  return Object.fromEntries(Object.entries(v).slice(0, 50).map(([k, x]) => [k, redact(x, depth + 1)]));
}

const made = new Set<string>(); // folders already created by this process: one mkdir per day, not per event
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

// Fail-silent: an event that cannot be written never breaks a hook.
export async function logEvent(home: string, sid: string, kind: EventKind, data: Record<string, unknown>, now = Date.now()): Promise<void> {
  try {
    if (!SID_RE.test(sid)) return;
    const dir = join(home, "events", day(now));
    if (!made.has(dir)) {
      await mkdir(dir, { recursive: true });
      made.add(dir);
    }
    await appendLine(join(dir, `${sid}.jsonl`), JSON.stringify({ v: 1, ts: new Date(now).toISOString(), sid, kind, data: redact(data) }));
  } catch {
    made.clear(); // the folder may have been pruned or removed: create it again next time
  }
}

// Events older than `days` go (ARCH §10).
export async function pruneEvents(home: string, now: number, dryRun = false, days = 30): Promise<string[]> {
  const root = join(home, "events");
  const cutoff = day(now - days * 86_400_000);
  const out: string[] = [];
  for (const d of await readdir(root).catch(() => [] as string[])) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || d >= cutoff) continue;
    out.push(`${dryRun ? "would remove" : "removed"} events ${d}`);
    if (!dryRun) await rm(join(root, d), { recursive: true, force: true });
  }
  return out;
}
