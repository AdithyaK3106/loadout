import { readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { readJsonWithBak } from "../../platform/fsx";
import { type Os, realOs, resolvePaths } from "../../platform/paths";
import { gcLinks, releaseSession } from "../activators/skills";
import { pruneEvents } from "../events";
import { SID_RE } from "../ids";
import { contextOut } from "../hookio";
import { startLine } from "../start-check";
import { updateNotice } from "../update-notice";
import { pidAlive as alive } from "../../platform/proc";
import { loadRun, type Run } from "../runs/store";
import { loadSession } from "../state/session";

// §8.6.3, at most 300 characters.
export const BOOTSTRAP = '[loadout] Add-ons are managed by loadout. When a message starting with "[loadout]" asks you to run loadout-scout, do it before other work. Use mcp__loadout__loadout_status to see what is active.';

const parse = (stdin: string): { session_id?: unknown; source?: unknown } => {
  try {
    const v = JSON.parse(stdin || "{}");
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
};

// Output for Claude Code: a bootstrap line on startup/clear, nothing otherwise. Never throws, never does slow work (V2).
export function sessionStart(stdin: string): string {
  const src = parse(stdin).source;
  return JSON.stringify(src === "startup" || src === "clear" ? contextOut("SessionStart", BOOTSTRAP) : {});
}

// §8.6.4: after resume or compact the model is told where the run stands. Reads two small files; never throws.
export async function resumeSummary(stdin: string, os: Os = realOs()): Promise<string> {
  try {
    const i = parse(stdin);
    const sid = i.session_id;
    if ((i.source !== "resume" && i.source !== "compact") || typeof sid !== "string" || !SID_RE.test(sid)) return "{}";
    const { home, project } = resolvePaths(os);
    const st = await loadSession(home, sid, project, 0);
    if (!st.run_id) return "{}";
    const run = await loadRun(st.project_dir, st.run_id);
    const text = runLine(run);
    return text ? JSON.stringify(contextOut("SessionStart", text)) : "{}";
  } catch {
    return "{}";
  }
}

export function runLine(run: Run, now = Date.now()): string | undefined {
  if (!["phase1", "awaiting_checkpoint", "running", "paused"].includes(run.status)) return undefined;
  const at = Date.parse(run.updated_at);
  if (run.status !== "paused" && (!Number.isFinite(at) || now - Date.parse(run.updated_at) > 30 * 60_000 && !(run.status === "awaiting_checkpoint" && now - at < 24 * 3_600_000))) return undefined; // abandoned: not advertised
  const mark = (p: Run["phases"][number]) => `${p.key} ${p.status === "done" ? "✔" : p.status}`;
  const next = { phase1: "Finish phase 1 here, then call mcp__loadout__loadout_checkpoint.", awaiting_checkpoint: "The plan awaits the user's decision: call mcp__loadout__loadout_checkpoint.", running: "Continue with mcp__loadout__loadout_next.", paused: "Paused: call mcp__loadout__loadout_resume to continue." }[run.status as "phase1" | "awaiting_checkpoint" | "running" | "paused"];
  return `[loadout] Run ${run.run_id} in progress: ${run.phases.map(mark).join(", ")}. ${next}`;
}

// SessionStart output: the run summary on resume/compact, the bootstrap line on startup/clear.
export async function sessionStartOut(stdin: string, os: Os = realOs(), version?: string): Promise<string> {
  const r = await resumeSummary(stdin, os);
  if (r !== "{}") return r;
  const base = sessionStart(stdin);
  if (parse(stdin).source !== "startup") return base;
  // A repair line comes first; the update notice waits for a session with nothing to repair.
  const broken = await startLine(os);
  const notice = broken ?? (version ? await updateNotice(os, version) : undefined);
  return notice ? JSON.stringify(contextOut("SessionStart", `${BOOTSTRAP}\n${notice}`)) : base;
}

// A session whose gateway is already gone gets its links released here; a live gateway releases its own.
export async function sessionEnd(stdin: string, os: Os = realOs()): Promise<string> {
  try {
    const sid = parse(stdin).session_id;
    if (typeof sid === "string" && SID_RE.test(sid)) {
      const { home, claude, project } = resolvePaths(os);
      const s = await loadSession(home, sid, project, 0);
      if (s.gateway_pid !== 0 && !alive(s.gateway_pid)) await releaseSession({ home, claude, sessionId: sid, pid: process.pid });
    }
  } catch {}
  return "{}";
}

// `loadout gc`: links of dead processes go; so do session files of dead gateways older than 7 days.
export async function gc(o: { os?: Os; dryRun?: boolean; now?: number } = {}): Promise<string[]> {
  const os = o.os ?? realOs();
  const { home, claude } = resolvePaths(os);
  const out: string[] = [];
  const l = (await readJsonWithBak<{ links: Record<string, { refs: { pid: number }[] }> }>(join(home, "state", "links.json")).catch(() => undefined))?.value?.links ?? {};
  const dead = Object.entries(l).filter(([, e]) => e.refs.length && e.refs.every((r) => !alive(r.pid))).map(([n]) => n);
  for (const n of dead) out.push(`${o.dryRun ? "would release" : "released"} link ${n}`);
  if (!o.dryRun && dead.length) await gcLinks({ home, claude, sessionId: "", pid: process.pid }, alive);
  const dir = join(home, "state", "sessions");
  for (const f of await readdir(dir).catch(() => [] as string[])) {
    if (!f.endsWith(".json")) continue;
    const file = join(dir, f);
    const sid = f.slice(0, -5);
    const age = (o.now ?? Date.now()) - ((await stat(file).catch(() => undefined))?.mtimeMs ?? Date.now());
    if (age < 7 * 86_400_000 || !SID_RE.test(sid)) continue;
    // pid -1 is the blank state loadSession returns for a missing or invalid file: those go too (after 7 days).
    const s = await loadSession(home, sid, "", -1).catch(() => undefined);
    if (s && (s.gateway_pid === -1 || (s.gateway_pid !== 0 && !alive(s.gateway_pid)))) {
      out.push(`${o.dryRun ? "would remove" : "removed"} session ${sid}`);
      if (!o.dryRun) await Promise.all([rm(file, { force: true }), rm(`${file}.bak`, { force: true })]);
    }
  }
  out.push(...(await pruneEvents(home, o.now ?? Date.now(), o.dryRun)));
  return out;
}
