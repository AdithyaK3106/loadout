import { appendFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";

// SIMPLIFY §13: LOADOUT_DEV=1 only. Counts and ids, never prompt text.
export interface DevRow { ts: string; routed: boolean; items: string[]; subagents: { type: string; addons: string[] }[]; hook_ms: number; cost_usd: number }

const file = (home: string) => join(home, "metrics", "dev.jsonl");

export async function appendRow(home: string, row: DevRow): Promise<void> {
  await mkdir(join(home, "metrics"), { recursive: true });
  await appendFile(file(home), `${JSON.stringify(row)}\n`);
}

export async function readRows(home: string): Promise<DevRow[]> {
  const text = await readFile(file(home), "utf8").catch(() => "");
  return text.split("\n").flatMap((l) => {
    try {
      return l ? [JSON.parse(l) as DevRow] : [];
    } catch {
      return []; // a half-written last line
    }
  });
}

const short = (id: string) => id.split("/").pop()!;

export function notice(r: DevRow): string {
  const agents = r.subagents.map((a) => `${a.type} got ${a.addons.length ? a.addons.map(short).join(", ") : "none"}`);
  return `[loadout dev] routed: ${r.items.map(short).join(", ") || "no add-ons"} | subagents: ${agents.join("; ") || "none"} | hook ${Math.round(r.hook_ms)} ms | $${r.cost_usd.toFixed(4)}`;
}

export function summary(rows: DevRow[], month: { spent: number; cap: number | "none" }): string {
  const spent = `This month: $${month.spent.toFixed(2)}${month.cap === "none" ? " (no cap)" : ` of $${month.cap}`}`;
  if (!rows.length) return `No dev-mode rows yet: set LOADOUT_DEV=1 and restart Claude Code.\n${spent}`;
  const routed = rows.filter((r) => r.routed);
  const ms = rows.map((r) => r.hook_ms).sort((a, b) => a - b);
  const pct = (p: number) => Math.round(ms[Math.max(0, Math.ceil(p * ms.length) - 1)]!); // nearest rank
  const sum = (ns: number[]) => ns.reduce((a, b) => a + b, 0);
  return [
    `Prompts: ${rows.length}, routed ${routed.length} (${Math.round((100 * routed.length) / rows.length)}%)`,
    `Add-ons per routed prompt: ${routed.length ? (sum(routed.map((r) => r.items.length)) / routed.length).toFixed(1) : "0"}`,
    "False skips and wrong add-ons: measured only on the labelled set (test/e2e/labelled.ts)",
    `Hook latency: p50 ${pct(0.5)} ms, p95 ${pct(0.95)} ms`,
    `Cost per prompt: $${(sum(rows.map((r) => r.cost_usd)) / rows.length).toFixed(4)}`,
    spent,
  ].join("\n");
}
