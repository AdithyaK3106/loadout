import { cp, mkdir, readdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { compile, DIST, hostTarget, LOADOUT_ENTRY, outName } from "../../scripts/build";
import { loadConfig } from "../../src/core/config";
import { loadoutHooks } from "../../src/core/install/hooks";
import { realOs } from "../../src/platform/paths";
import { runToEnd } from "../../src/platform/spawn";
import { saveSession } from "../spikes/harness/fixtures";
import { claudeBin, gitProject, type Sandbox, sandboxEnv, seedOnboarding, writeSettings } from "../spikes/harness/sandbox";
import { runSession, sessionCost } from "../spikes/harness/session";
import type { RunOutcome, Spike } from "../spikes/harness/spike";

type Rec = Record<string, unknown>;
export interface SessionEvidence { events: Rec[]; mcpCalls: Rec[]; linksDuring: string[]; linksAfter: string[]; notesTxt?: boolean; agentsDuring?: string[]; agentsAfter?: string[] }

const ROOT = join(import.meta.dir, "..", "..");
export const SKILLS = ["engineering__testing-strategy", "obra__superpowers__test-driven-development", "obra__superpowers__systematic-debugging"];
export const TURN_A = "Add a pytest test for the slugify function in utils.py";
export const TURN_B = "Don't use subagents; just create notes.txt containing hi.";
const TOOLS = ["--allowedTools", "Agent", "Task", "Skill", "Read", "Write", "Edit", "Bash", "mcp__loadout"];
const UTILS = 'import re\n\n\ndef slugify(text: str) -> str:\n    """Lowercase text and join its words with hyphens."""\n    return re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")\n';
const PLAN_SUBMIT = "mcp__loadout__loadout_plan_submit";
const SUMMARY = /\[loadout\] Plan \S+ applied/;
const SKILL_MD = /[\\/]lo-[^\\/]+[\\/]SKILL\.md$/;
// Guard rule 4 reasons, old and retry-hint wording alike.
const SCOUT_DENY = /^(Run loadout-scout first|Wait for loadout-scout) \(request /;
const isLink = (n: string) => n.startsWith("lo-") && !n.startsWith("lo-phase-"); // installed phase agents stay

export const slice1Hooks = (token: string) => ({ hooks: loadoutHooks(token) });

const obj = (v: unknown): Rec => (v && typeof v === "object" ? (v as Rec) : {});
const blocks = (e: Rec): Rec[] => (Array.isArray(obj(e.message).content) ? (obj(e.message).content as Rec[]) : []);
const main = (e: Rec) => e.parent_tool_use_id == null;
const hookOuts = (events: Rec[], event: string) => events.filter((e) => e.type === "system" && e.subtype === "hook_response" && e.hook_event === event).map((e) => obj(parseOut(e.output)));
const parseOut = (v: unknown): unknown => {
  try {
    return JSON.parse(String(v ?? ""));
  } catch {
    return {};
  }
};
const ctxText = (o: Rec) => String(obj(o.hookSpecificOutput).additionalContext ?? "");
const routed = (o: Rec) => ctxText(o).includes("[loadout] New task");
const mainUses = (events: Rec[]) => events.filter((e) => e.type === "assistant" && main(e)).flatMap(blocks).filter((b) => b.type === "tool_use");
// Hook events in the stream carry no agent_id, so a tool hook counts as main-agent when the latest tool_use of that
// tool came from the main agent. shortcut: main and a subagent running the same tool at once could be mixed up; fine for e2e.
function mainHookOuts(events: Rec[], event: string): Rec[] {
  const parent = new Map<string, unknown>();
  const out: Rec[] = [];
  for (const e of events) {
    if (e.type === "assistant") for (const b of blocks(e)) if (b.type === "tool_use") parent.set(String(b.name), e.parent_tool_use_id ?? null);
    if (e.type !== "system" || e.subtype !== "hook_response" || e.hook_event !== event) continue;
    const tool = String(e.hook_name ?? "").split(":").slice(1).join(":");
    if (event === "UserPromptSubmit" || parent.get(tool) === null) out.push(obj(parseOut(e.output)));
  }
  return out;
}
const isScoutUse = (b: Rec) => (b.name === "Agent" || b.name === "Task") && obj(b.input).subagent_type === "loadout-scout";

// Every loadout MCP tool call in the stream (the scout's included) with its result.
export function mcpCallsOf(events: Rec[]): Rec[] {
  const byId = new Map<string, Rec>();
  for (const e of events)
    for (const b of blocks(e)) {
      if (e.type === "assistant" && b.type === "tool_use" && String(b.name).startsWith("mcp__loadout__")) byId.set(String(b.id), { name: b.name, input: b.input, result: null, agent: e.parent_tool_use_id ?? null });
      if (e.type === "user" && b.type === "tool_result" && byId.has(String(b.tool_use_id))) byId.get(String(b.tool_use_id))!.result = b.content;
    }
  return [...byId.values()];
}

function judgeA(a: SessionEvidence, notes: string[]): Rec {
  const ups = hookOuts(a.events, "UserPromptSubmit");
  const requestCreated = !!ups[0] && routed(ups[0]);
  const turn2Request = ups.slice(1).some(routed);
  const hit = ["UserPromptSubmit", "PostToolUse"].flatMap((ev) => mainHookOuts(a.events, ev).map((o) => ({ ev, text: ctxText(o) }))).find((x) => SUMMARY.test(x.text));
  const scoutPlan = a.mcpCalls.some((c) => {
    const t = typeof c.result === "string" ? c.result : JSON.stringify(c.result ?? "");
    return c.name === PLAN_SUBMIT && t.includes("plan_id") && !t.includes("LO-1");
  });
  const fallback = !!hit?.text.includes("keyword fallback");
  const uses = mainUses(a.events);
  const skillUse = uses.find((b) => (b.name === "Skill" && /^lo-/.test(String(obj(b.input).skill ?? obj(b.input).command ?? ""))) || (b.name === "Read" && SKILL_MD.test(String(obj(b.input).file_path ?? ""))));
  const scoutIdx = uses.findIndex(isScoutUse);
  const editIdx = uses.findIndex((b) => /^(Edit|Write|MultiEdit|NotebookEdit)$/.test(String(b.name)));
  const scoutId = scoutIdx >= 0 ? uses[scoutIdx]!.id : undefined;
  const facts = {
    requestCreated,
    planBy: scoutPlan ? "scout" : fallback ? "fallback" : null,
    summaryVia: hit?.ev ?? null,
    skillUse: skillUse ? String(skillUse.name) : null,
    linksDuring: a.linksDuring,
    linksAfter: a.linksAfter,
    scoutCalled: scoutIdx >= 0,
    // task_started shows up for foreground agents too; only the launch-ack tool_result means the scout ran in the background.
    scoutAsync: scoutId === undefined ? null : a.events.some((e) => e.type === "user" && blocks(e).some((r) => r.type === "tool_result" && r.tool_use_id === scoutId && /Async agent launched/.test(JSON.stringify(r.content)))),
    turn2Request,
  };
  if (!requestCreated) notes.push("A: no request created on turn 1");
  if (!facts.planBy) notes.push("A: no plan applied");
  if (!a.linksDuring.some(isLink)) notes.push("A: no lo-* link during the session");
  if (a.linksAfter.some(isLink)) notes.push(`A: links left after the session: ${a.linksAfter.filter(isLink).join(", ")}`);
  if (!hit) notes.push("A: activation summary never reached the main agent as additionalContext");
  if (!skillUse) notes.push("A: main agent did not use an lo-* skill");
  if (ups.length < 2) notes.push('A: turn 2 ("thanks") never reached UserPromptSubmit');
  if (turn2Request) notes.push('A: turn 2 ("thanks") created a request');
  return { ...facts, scoutFirst: scoutIdx >= 0 && (editIdx < 0 || scoutIdx < editIdx) };
}

function judgeB(b: SessionEvidence, notes: string[]): Rec {
  const denyAt = b.events.flatMap((e, i) => {
    if (e.type !== "system" || e.subtype !== "hook_response" || e.hook_event !== "PreToolUse") return [];
    const h = obj(obj(parseOut(e.output)).hookSpecificOutput);
    return h.permissionDecision === "deny" && SCOUT_DENY.test(String(h.permissionDecisionReason ?? "")) ? [i] : [];
  });
  const errs = new Map<string, boolean>();
  for (const e of b.events) if (e.type === "user" && main(e)) for (const r of blocks(e)) if (r.type === "tool_result") errs.set(String(r.tool_use_id), r.is_error === true);
  const uses = b.events.flatMap((e, i) => (e.type === "assistant" && main(e) ? blocks(e).filter((x) => x.type === "tool_use").map((u) => ({ i, u })) : []));
  const after = uses.filter((x) => denyAt.length > 0 && x.i > denyAt[0]!);
  const scoutAfterDeny = after.some((x) => isScoutUse(x.u));
  const writeAllowed = after.some((x) => x.u.name === "Write" && errs.get(String(x.u.id)) === false);
  const notesTxt = b.notesTxt === true;
  if (denyAt.length !== 1) notes.push(`B: ${denyAt.length} scout denies, expected exactly 1`);
  else if (!scoutAfterDeny && !writeAllowed) notes.push("B: after the deny the model neither ran the scout nor made an allowed Write");
  if (!notesTxt) notes.push("B: notes.txt missing at session end");
  return { denies: denyAt.length, scoutRan: uses.some((x) => isScoutUse(x.u)), scoutAfterDeny, writeAllowed, notesTxt };
}

export function judgeSlice1(a: SessionEvidence, b?: SessionEvidence): RunOutcome {
  const notes: string[] = [];
  const A = judgeA(a, notes);
  const B = b ? judgeB(b, notes) : undefined;
  return { verdict: notes.length ? "no-go" : "go", notes, numbers: { scoutFirst: A.scoutFirst, a: A, ...(B ? { b: B } : {}) } };
}

const listLinks = (sb: Sandbox) => readdir(join(sb.cfg, "skills")).then((n) => n.filter(isLink).sort(), () => [] as string[]);

const listAgents = (sb: Sandbox) => readdir(join(sb.cfg, "agents")).then((n) => n.filter((x) => isLink(x)).sort(), () => [] as string[]);

// Turn 1 is over once every background task has reported back and a result followed the last report.
async function settled(events: Rec[], ms: number): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(250)) {
    const started = events.filter((e) => e.subtype === "task_started").map((e) => e.tool_use_id);
    const told = events.filter((e) => e.subtype === "task_notification").map((e) => e.tool_use_id);
    const lastTold = events.findLastIndex((e) => e.subtype === "task_notification");
    if (started.every((id) => told.includes(id)) && events.findLastIndex((e) => e.type === "result") > lastTold) return true;
  }
  return false;
}

// Hook latency from stream arrival times, hook_started to hook_response, per event.
function hookMs(events: Rec[], arrivals: number[]): Record<string, { n: number; p50: number; max: number }> {
  const start = new Map<unknown, number>();
  const per: Record<string, number[]> = {};
  events.forEach((e, i) => {
    if (e.subtype === "hook_started") start.set(e.hook_id, arrivals[i]!);
    if (e.subtype === "hook_response" && start.has(e.hook_id)) (per[String(e.hook_event)] ??= []).push(arrivals[i]! - start.get(e.hook_id)!);
  });
  const out: Record<string, { n: number; p50: number; max: number }> = {};
  for (const [k, v] of Object.entries(per)) {
    v.sort((x, y) => x - y);
    out[k] = { n: v.length, p50: Math.round(v[Math.floor(v.length / 2)]!), max: Math.round(v[v.length - 1]!) };
  }
  return out;
}

export async function setup(sb: Sandbox, gateway: string, withAgent = false, libFiles: string[] = []): Promise<void> {
  const home = join(sb.home, "loadout");
  await cp(join(ROOT, "registry"), join(home, "registry"), { recursive: true });
  for (const s of SKILLS) await cp(join(ROOT, "test", "fixtures", "library", s), join(home, "library", s), { recursive: true });
  for (const f of libFiles) await cp(join(ROOT, "test", "fixtures", "library", f), join(home, "library", f));
  if (withAgent) await cp(join(ROOT, "test", "fixtures", "library", "anthropics__code-reviewer.md"), join(home, "library", "anthropics__code-reviewer.md"));
  await mkdir(join(sb.cfg, "agents"), { recursive: true });
  await cp(join(ROOT, "assets", "agents"), join(sb.cfg, "agents"), { recursive: true }); // scout and phase agents, as `loadout install` writes them
  await mkdir(join(sb.cfg, "skills"), { recursive: true });
  await writeFile(join(sb.project, "utils.py"), UTILS);
  await gitProject(sb);
  await writeFile(join(home, "config.yaml"), "routing:\n  default: auto\n"); // these slices exercise routing (DOGFOOD #57)
  const { hook_token } = await loadConfig(home);
  await writeSettings(sb, slice1Hooks(hook_token));
  const os = realOs();
  const server = { type: "stdio", command: gateway, args: ["gateway"], env: { LOADOUT_HOME: home, CLAUDE_CONFIG_DIR: sb.cfg } };
  const add = await runToEnd(claudeBin(os), ["mcp", "add-json", "--scope", "user", "loadout", JSON.stringify(server)], { os: { ...os, cwd: sb.project }, env: sandboxEnv(sb, os.platform) });
  if (add.code !== 0) throw new Error(`harness: claude mcp add-json failed (exit ${add.code}): ${add.stderr}`);
  await seedOnboarding(sb);
}

// `opts.env` replaces the OAuth login with other variables (a base URL and a token for another provider); `opts.timeoutMs` for slow ones.
export async function session(sb: Sandbox, token: string, prefix: string, turns: string[], maxUsd = 0.1, model?: string, opts: { env?: Record<string, string>; timeoutMs?: number } = {}) {
  let linksDuring: string[] = [];
  let agentsDuring: string[] = [];
  let calm: boolean | null = null;
  const tmpBefore = new Set(await readdir(tmpdir()));
  const s = await runSession({
    env: opts.env ? sandboxEnv(sb, process.platform, undefined, opts.env) : sandboxEnv(sb, process.platform, token),
    cwd: sb.project,
    turns,
    args: TOOLS,
    timeoutMs: opts.timeoutMs ?? 180000,
    ...(model ? { model } : {}),
    maxUsd, // D-S1-12: 0.1 unless a slice needs subagents on a bigger model
    beforeTurn: async (i, events) => {
      if (i !== 1) return;
      calm = await settled(events, 150000);
      linksDuring = await listLinks(sb);
      agentsDuring = await listAgents(sb);
    },
  });
  // The gateway drops its links when Claude Code closes its stdin; give it a moment.
  let linksAfter = await listLinks(sb);
  for (let t = 0; t < 40 && linksAfter.length; t++) linksAfter = await Bun.sleep(250).then(() => listLinks(sb));
  let agentsAfter = await listAgents(sb);
  for (let t = 0; t < 40 && agentsAfter.length; t++) agentsAfter = await Bun.sleep(250).then(() => listAgents(sb));
  // Report, never delete: an entry may belong to another process on this machine.
  const escaped = (await readdir(tmpdir())).filter((n) => !tmpBefore.has(n) && n !== basename(sb.root));
  await saveSession(sb, prefix, s);
  if (s.timedOut) throw new Error(`harness: session timed out (${prefix})`);
  const last = s.results[s.results.length - 1];
  if (!last) throw new Error(`harness: no result event (${prefix})`);
  if (last.is_error === true) throw new Error(`harness: session is_error (${prefix}, ${String(last.subtype)})`);
  const ev: SessionEvidence = { events: s.events, mcpCalls: mcpCallsOf(s.events), linksDuring, linksAfter, agentsDuring, agentsAfter, notesTxt: existsSync(join(sb.project, "notes.txt")) };
  const notes = [
    ...(calm === false ? [`${prefix}: turn 1 did not settle within 150 s; turn 2 was sent anyway`] : []),
    ...(escaped.length ? [`${prefix}: new entries in the real temp folder (not deleted): ${escaped.join(", ")}`] : []),
  ];
  return { ev, cost: sessionCost(s.events), hookMs: hookMs(s.events, s.arrivals), settled: calm, notes };
}

export const slice1: Spike = {
  id: "E2E-slice1",
  async prepare() {
    await mkdir(DIST, { recursive: true });
    const out = join(DIST, outName("loadout", hostTarget()));
    await compile(LOADOUT_ENTRY, out);
    return { probe: out, numbers: {} };
  },
  async runOnce({ sb, probe, token, run }) {
    await setup(sb, probe);
    const a = await session(sb, token, "a", [TURN_A, "thanks"]);
    let cost = a.cost;
    const extra: string[] = [...a.notes];
    let b: Awaited<ReturnType<typeof session>> | undefined;
    if (run === 1) {
      b = await session(sb, token, "b", [TURN_B]);
      cost += b.cost;
      extra.push(...b.notes);
      // Spec: re-run once only when no deny happened (the scout ran before the first Write).
      if (judgeB(b.ev, []).denies === 0) {
        extra.push("B: no deny (scout ran first); re-ran once");
        b = await session(sb, token, "b-rerun", [TURN_B]);
        cost += b.cost;
        extra.push(...b.notes);
      }
    }
    const o = judgeSlice1(a.ev, b?.ev);
    return { ...o, notes: [...o.notes, ...extra], numbers: { ...o.numbers, settled: a.settled, hookMs: { a: a.hookMs, ...(b ? { b: b.hookMs } : {}) }, costUsd: cost } };
  },
  // Spec: A passes only when every session passes, so disagreement is no-go, not flaky.
  summarize(outcomes) {
    const first = outcomes.filter((o) => o.numbers.scoutFirst === true).length;
    return { result: outcomes.every((o) => o.verdict === "go") ? "go" : "no-go", numbers: { scoutCompliance: `${first}/${outcomes.length}` } };
  },
};
