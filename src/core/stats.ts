import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { linkName } from "./activators/skills";

// FR-X2 / ARCH §9.10: everything is computed from the event files when asked; there is no separate store.
export interface Ev { v?: number; ts: string; sid: string; kind: string; data: Record<string, unknown> }

export async function readEvents(home: string, days: number, now = Date.now()): Promise<Ev[]> {
  const root = join(home, "events");
  const since = new Date(now - days * 86_400_000).toISOString().slice(0, 10);
  const out: Ev[] = [];
  for (const day of (await readdir(root).catch(() => [] as string[])).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && d >= since).sort()) {
    for (const f of (await readdir(join(root, day)).catch(() => [] as string[])).filter((x) => x.endsWith(".jsonl"))) {
      for (const line of (await readFile(join(root, day, f), "utf8").catch(() => "")).split("\n")) {
        if (!line) continue;
        try {
          const e = JSON.parse(line) as Ev;
          if (e && typeof e.kind === "string" && typeof e.sid === "string" && e.data && typeof e.data === "object") out.push(e);
        } catch {} // a torn last line is not an error
      }
    }
  }
  return out;
}

export interface Report {
  sessions: number;
  prompts: { routed: number; skipped: Record<string, number> };
  plans: { scout: number; fallback: number };
  runs: { started: number; completed: number; failed: number; cancelled: number };
  items: { id: string; activated: number; used: number }[];
  misses: { requests: number; unplannedCalls: number; overrides: number; fallbacks: number; neverUsed: number };
  guard: { denies: number; byReason: Record<string, number> };
  errors: Record<string, number>; // by reason, e.g. "launch effort differs", "model_unavailable"
  unplanned: { name: string; calls: number }[];
}

const num = (m: Record<string, number>, k: string) => (m[k] = (m[k] ?? 0) + 1);
const ids = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

export function aggregate(events: Ev[]): Report {
  const skipped: Record<string, number> = {};
  const byReason: Record<string, number> = {};
  const unplanned: Record<string, number> = {};
  const act = new Map<string, number>();
  const usedNames = new Map<string, Set<string>>(); // sid -> add-on names called
  const activeBySid = new Map<string, Set<string>>();
  const r: Report = { sessions: new Set(events.map((e) => e.sid)).size, prompts: { routed: 0, skipped }, plans: { scout: 0, fallback: 0 }, runs: { started: 0, completed: 0, failed: 0, cancelled: 0 }, items: [], misses: { requests: 0, unplannedCalls: 0, overrides: 0, fallbacks: 0, neverUsed: 0 }, guard: { denies: 0, byReason }, errors: {}, unplanned: [] };
  for (const e of events) {
    const d = e.data;
    switch (e.kind) {
      case "route": r.prompts.routed++; break;
      case "skip": num(skipped, String(d.reason ?? "other")); break;
      case "plan": r.plans.scout++; break;
      case "fallback": r.plans.fallback++; r.misses.fallbacks++; break;
      case "override": r.misses.overrides++; break;
      case "request": r.misses.requests++; break;
      case "guard": r.guard.denies++; num(byReason, String(d.reason ?? "other")); break;
      case "error": num(r.errors, String(d.reason ?? d.kind ?? "other")); break;
      case "activate": {
        const set = activeBySid.get(e.sid) ?? new Set<string>();
        for (const id of [...ids(d.skills), ...ids(d.agents), ...ids(d.modes)]) {
          act.set(id, (act.get(id) ?? 0) + 1);
          set.add(id);
        }
        activeBySid.set(e.sid, set);
        break;
      }
      case "run":
        if (d.status === undefined || (d.phases !== undefined)) r.runs.started++;
        else if (d.status === "completed") r.runs.completed++;
        else if (d.status === "failed") r.runs.failed++;
        else if (d.status === "cancelled") r.runs.cancelled++;
        break;
      case "tool": {
        const name = String(d.name ?? "");
        const set = usedNames.get(e.sid) ?? new Set<string>();
        set.add(name);
        usedNames.set(e.sid, set);
        if (d.loadout === false && d.planned === false) {
          r.misses.unplannedCalls++;
          num(unplanned, name);
        }
        break;
      }
    }
  }
  // Used: an activated item whose link name (or the item id for MCP) shows up in the same session's tool events.
  const used = new Map<string, number>();
  let never = 0;
  for (const [sid, ids_] of activeBySid) {
    const names = usedNames.get(sid) ?? new Set<string>();
    for (const id of ids_) {
      if (names.has(linkName(id)) || [...names].some((n) => n === id || n.startsWith(`${id}/`))) used.set(id, (used.get(id) ?? 0) + 1);
      else if (!id.includes("/") && ["ponytail", "caveman"].includes(id)) continue; // modes are text: there is no call to see
      else never++;
    }
  }
  r.misses.neverUsed = never;
  r.items = [...act].map(([id, activated]) => ({ id, activated, used: used.get(id) ?? 0 })).sort((a, b) => b.activated - a.activated || a.id.localeCompare(b.id));
  r.unplanned = Object.entries(unplanned).map(([name, calls]) => ({ name, calls })).sort((a, b) => b.calls - a.calls).slice(0, 10);
  return r;
}

export function formatReport(r: Report, days: number): string {
  const L: string[] = [];
  L.push(`loadout stats, last ${days} day(s): ${r.sessions} session(s)`);
  const skips = Object.entries(r.prompts.skipped).map(([k, v]) => `${v} ${k}`).join(", ");
  L.push(`prompts: ${r.prompts.routed} routed${skips ? `, skipped: ${skips}` : ""}`);
  L.push(`plans: ${r.plans.scout} from the scout, ${r.plans.fallback} keyword fallback`);
  if (r.runs.started) L.push(`runs: ${r.runs.started} started, ${r.runs.completed} completed, ${r.runs.failed} failed, ${r.runs.cancelled} cancelled`);
  L.push(`misses: ${r.misses.requests} request(s), ${r.misses.unplannedCalls} unplanned add-on call(s), ${r.misses.overrides} override(s), ${r.misses.fallbacks} fallback(s), ${r.misses.neverUsed} activated but never used`);
  if (r.guard.denies) L.push(`guard: ${r.guard.denies} block(s) (${Object.entries(r.guard.byReason).map(([k, v]) => `${v} ${k}`).join(", ")})`);
  const errs = Object.entries(r.errors).map(([k, v]) => `${v} ${k}`).join(", ");
  if (errs) L.push(`errors: ${errs}`);
  if (r.items.length) {
    L.push("add-ons (activated / used):");
    for (const i of r.items.slice(0, 15)) L.push(`  ${i.id}: ${i.activated} / ${i.used}`);
  }
  if (r.unplanned.length) {
    L.push("called but not planned:");
    for (const u of r.unplanned) L.push(`  ${u.name}: ${u.calls}`);
  }
  return L.join("\n");
}
