import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { writeFileAtomic } from "../../src/platform/fsx";
import { realOs } from "../../src/platform/paths";
import { runToEnd } from "../../src/platform/spawn";
import { saveSession } from "./harness/fixtures";
import { aggregate, aggregateByKey, type Verdict } from "./harness/ledger";
import { cmdHook, gitProject, installProbe, sandboxEnv } from "./harness/sandbox";
import { runSession, sessionCost as cost } from "./harness/session";
import { hostProbe, OS_INDEPENDENT, type RunOutcome, type RunContext, type Spike } from "./harness/spike";
import { completedLaunch } from "./s8";

type Rec = Record<string, unknown>;
const obj = (v: unknown): Rec => (v && typeof v === "object" ? (v as Rec) : {});
const blocks = (e: Rec): Rec[] => (Array.isArray(obj(e.message).content) ? (obj(e.message).content as Rec[]) : []);
const parse = (s: unknown): Rec => {
  try {
    return obj(JSON.parse(String(s ?? "")));
  } catch {
    return {};
  }
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const isAgent = (n: unknown) => n === "Agent" || n === "Task";

const SWEEP = [0, 1, 2, 5, 10]; // seconds, D-05
const PROBE = "/list-agents"; // local turn, $0
const ISO_SUB = "Run pwd with Bash, then use Write to create lo-s3.txt containing ok in the current folder, then reply done.";

export interface Opt { model?: string; effort?: string; isolation?: string }
export const ask = (name: string, sub = "Reply with exactly: ok", o: Opt = {}): string => {
  const extra = (o.model ? `, model "${o.model}"` : "") + (o.effort ? `, effort "${o.effort}"` : "") + (o.isolation ? `, isolation "${o.isolation}"` : "");
  return `Call the Agent tool once with subagent_type "${name}", description "s3 probe" and prompt "${sub}"${extra}. Do not use any other agent type or tool. Then reply done.`;
};

export interface Free { name: string; events: Rec[]; arrivals: number[]; stamp: number }
export interface Arm { name: string; events: Rec[]; hookCalls: Rec[]; worktrees?: string }
export interface JudgeInput {
  absent: Free;
  fine: Free;
  d: (Arm & { targetS: number; mutatedAt: number })[];
  newSession: { name: string; events: Rec[] };
  opt?: Arm;
  baked?: Arm;
  background?: Arm;
}

const inits = (events: Rec[]): number[] => events.flatMap((e, k) => (e.type === "system" && e.subtype === "init" ? [k] : []));
const lists = (e: Rec | undefined, name: string): boolean => Array.isArray(e?.agents) && (e!.agents as unknown[]).some((a) => a === name || String(a).endsWith(":" + name));
const listed = (events: Rec[], name: string): boolean => inits(events).some((k) => lists(events[k], name));

interface Call { id: unknown; input: Rec; pre?: Rec; post?: Rec; tr: Rec; agentId?: string; launched: boolean; note?: string }

// Every main-agent Agent call to this agent type, linked to its hook records by tool_use_id (D-06: hooks and tool results only).
function callsOf(a: { events: Rec[]; hookCalls: Rec[] }, name: string): Call[] {
  const uses = a.events.filter((e) => e.type === "assistant" && e.parent_tool_use_id == null).flatMap(blocks).filter((b) => b.type === "tool_use" && isAgent(b.name) && obj(b.input).subagent_type === name);
  return uses.map((u) => {
    const hook = (ev: string) => a.hookCalls.find((h) => h.event === ev && parse(h.stdin).tool_use_id === u.id);
    const pre = hook("PreToolUse");
    const post = hook("PostToolUse");
    const tr = obj(parse(post?.stdin).tool_response);
    const agentId = typeof tr.agentId === "string" ? tr.agentId : undefined;
    const errored = a.events.some((e) => e.type === "user" && blocks(e).some((b) => b.type === "tool_result" && b.tool_use_id === u.id && b.is_error === true));
    const started = a.hookCalls.some((h) => h.event === "SubagentStart" && parse(h.stdin).agent_type === name && (agentId === undefined || parse(h.stdin).agent_id === agentId));
    const launched = !!pre && !!post && completedLaunch(post, name) && started && !hook("PostToolUseFailure") && !errored;
    return { id: u.id, input: obj(u.input), pre, post, tr, agentId, launched, note: launched ? undefined : `Agent call failed (${hook("PostToolUseFailure") ? "PostToolUseFailure" : errored ? "tool_result is_error" : "no launch"})` };
  });
}

const effortOf = (a: Arm, c?: Call): string | null => {
  const stop = c?.agentId ? a.hookCalls.find((h) => h.event === "SubagentStop" && parse(h.stdin).agent_id === c.agentId) : undefined;
  const lvl = obj(parse(stop?.stdin).effort).level;
  return typeof lvl === "string" ? lvl : null;
};

function isolationOf(a: Arm, c?: Call): { ok: boolean; worktreePath: string | null; subagentCwd: string | null } {
  const project = String(parse(a.hookCalls.find((h) => h.event === "PreToolUse" && isAgent(parse(h.stdin).tool_name))?.stdin).cwd ?? "");
  const wp = typeof c?.tr.worktreePath === "string" ? c.tr.worktreePath : null;
  const bash = c?.agentId ? a.hookCalls.find((h) => h.event === "PreToolUse" && parse(h.stdin).tool_name === "Bash" && parse(h.stdin).agent_id === c.agentId) : undefined;
  const cwd = bash ? String(parse(bash.stdin).cwd ?? "") || null : null;
  const ok = (!!wp && wp !== project) || (!!cwd && cwd !== project && (a.worktrees ?? "").includes(cwd));
  return { ok: !!c?.launched && ok, worktreePath: wp, subagentCwd: cwd };
}

const v = (b: boolean): Verdict => (b ? "go" : "no-go");

// Pure and non-throwing, so runOnce can decide on the baked arm with the same rule the judge uses.
export function optionVerdicts(a: Arm): { verdicts: Record<string, Verdict>; missing: string[]; notes: string[]; detail: Rec } {
  const cs = callsOf(a, a.name);
  const notes: string[] = [];
  const missing: string[] = [];
  const pick = (opt: keyof Opt, val: string) => {
    const c = cs.find((x) => x.input[opt] === val);
    if (!c) missing.push(opt);
    return c;
  };
  const m = pick("model", "sonnet");
  const lo = pick("effort", "low");
  const hi = pick("effort", "high");
  const iso = pick("isolation", "worktree");
  const base = cs.find((x) => x.input.model === undefined && x.input.effort === undefined && x.input.isolation === undefined);
  const resolvedModel = m?.launched ? String(m.tr.resolvedModel ?? "") : null;
  const levels = [effortOf(a, lo), effortOf(a, hi)];
  if (levels.some((l) => l === null)) notes.push("effort not visible in SubagentStop");
  const i = isolationOf(a, iso);
  return {
    verdicts: { model: v(!!resolvedModel && /sonnet/i.test(resolvedModel)), effort: v(!!lo?.launched && !!hi?.launched && levels[0] === "low" && levels[1] === "high"), isolation: v(i.ok) },
    missing,
    notes,
    detail: { resolvedModel, effortLow: levels[0], effortHigh: levels[1], baselineEffort: effortOf(a, base), worktreePath: i.worktreePath, subagentCwd: i.subagentCwd },
  };
}

export function bakedVerdicts(a: Arm): Record<string, Verdict> {
  const c = callsOf(a, a.name)[0];
  return { bakedModel: v(!!c?.launched && /sonnet/i.test(String(c.tr.resolvedModel ?? ""))), bakedEffort: v(!!c?.launched && effortOf(a, c) === "high"), bakedIsolation: v(isolationOf(a, c).ok) };
}

// First per-turn init that lists the name, minus the stamp (same performance.now clock as arrivals).
const initMs = (f: Free): number | null => {
  const k = inits(f.events).find((j) => lists(f.events[j], f.name));
  return k === undefined ? null : Math.round(f.arrivals[k]! - f.stamp);
};

export function judge(i: JudgeInput): RunOutcome {
  const notes: string[] = [];
  const verdicts: Record<string, Verdict> = {};
  let fallbackVerdicts: Record<string, Verdict> | undefined;
  const delays = i.d.map((a) => {
    const c = callsOf(a, a.name)[0];
    if (!c) {
      if (listed(a.events, a.name)) throw new Error(`harness: model did not call Agent (d${a.targetS})`);
      notes.push(`d${a.targetS}: agent not listed, model made no Agent call`);
    } else if (!c.launched) notes.push(`d${a.targetS}: ${c.note}`);
    return { targetS: a.targetS, actualMs: c?.pre ? Date.parse(String(c.pre.ts)) - a.mutatedAt : null, launched: !!c?.launched };
  });
  const hit = delays.filter((d) => d.launched && d.actualMs !== null).map((d) => d.actualMs!);
  const fine = initMs(i.fine);
  let detail: Rec = {};
  if (i.d.length) verdicts.pickup = v(delays.some((d) => d.launched));
  if (i.opt) {
    const o = optionVerdicts(i.opt);
    for (const k of o.missing) throw new Error(`harness: model did not pass ${k}`);
    Object.assign(verdicts, o.verdicts);
    notes.push(...o.notes);
    detail = o.detail;
  }
  if (i.baked) fallbackVerdicts = bakedVerdicts(i.baked);
  // Launches that failed at <actualMs> prove the wait must exceed that; pad one second.
  const failed = delays.filter((d) => !d.launched && d.actualMs !== null).map((d) => d.actualMs!);
  const recommendS = Math.max(4, failed.length ? Math.ceil(Math.max(...failed) / 1000) + 1 : 0);
  if (i.d.length) {
    notes.push(
      verdicts.pickup === "go"
        ? `ARCH waits >= 2 s before launch; measured pickup ${hit.length ? Math.min(...hit) : null} ms (sweep), registry ${fine} ms (free), recommend at least ${recommendS} s`
        : "pickup no-go: use general-purpose with inline instructions (S10 go)",
    );
  } else notes.push("paid stage skipped (placeholder token)");
  const bg = i.background && callsOf(i.background, i.background.name)[0];
  const costByArm: Record<string, number> = { absent: cost(i.absent.events), fine: cost(i.fine.events), newSession: cost(i.newSession.events) };
  for (const a of i.d) costByArm[`d${a.targetS}`] = cost(a.events);
  for (const [k, a] of Object.entries({ opt: i.opt, baked: i.baked, background: i.background })) if (a) costByArm[k] = cost(a.events);
  return {
    verdict: Object.values(verdicts).includes("no-go") ? "no-go" : "go",
    notes,
    numbers: {
      verdicts,
      ...(fallbackVerdicts ? { fallbackVerdicts } : {}),
      delays,
      firstPickupMs: hit.length ? Math.min(...hit) : null,
      fineDelayMs: fine,
      newSessionSees: listed(i.newSession.events, i.newSession.name),
      absentFolderPickedUp: listed(i.absent.events, i.absent.name),
      ...detail,
      backgroundNote: bg ? (bg.tr.status ?? null) : null,
      costUsd: Object.values(costByArm).reduce((s, x) => s + x, 0),
      costByArm,
    },
  };
}

const agentFile = (name: string, extra = ""): string => `---\nname: ${name}\ndescription: Loadout S3 probe agent\nmodel: haiku\n${extra}---\nDo exactly what the prompt says, nothing else.\n`;

export const s3: Spike = {
  osIndependent: OS_INDEPENDENT,
  id: "S3",
  fallback:
    "pickup: general-purpose with inline instructions (S10 go); per-call options: settings baked into the agent file frontmatter, proof in numbers.fallbackVerdicts (bakedModel, bakedEffort, bakedIsolation)",
  async prepare() {
    return { probe: await hostProbe(), numbers: {} };
  },
  async runOnce({ sb, probe, token, run }: RunContext) {
    const paid = token !== "placeholder";
    const nonce = crypto.randomUUID().slice(0, 8);
    const nm = (a: string) => `lo-s3-${nonce}-${a}`;
    await gitProject(sb);
    const agents = join(sb.project, ".claude", "agents");
    await mkdir(agents, { recursive: true }); // must exist before any session (RESEARCH Pitfall 1)
    const absentProject = join(sb.root, "project-absent");
    await mkdir(join(absentProject, ".claude"), { recursive: true });
    const write = (dir: string, a: string, extra = "") => writeFileAtomic(join(dir, `${nm(a)}.md`), agentFile(nm(a), extra));
    const hook = (ev: string, matcher: string) => [cmdHook(probe, sb.fixtures, ev, { matcher })];
    await installProbe(sb, probe, {
      hooks: {
        PreToolUse: hook("PreToolUse", "^(Agent|Task|Bash)$"),
        PostToolUse: hook("PostToolUse", "^(Agent|Task)$"),
        PostToolUseFailure: hook("PostToolUseFailure", "^(Agent|Task)$"),
        SubagentStart: [cmdHook(probe, sb.fixtures, "SubagentStart")],
        SubagentStop: [cmdHook(probe, sb.fixtures, "SubagentStop")],
      },
    });
    const env = sandboxEnv(sb, process.platform, token, { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1" });
    const tools = ["--allowedTools", "Agent", "Task", "Bash", "Write"];
    const session = async (arm: string, cwd: string, turns: string[], o: { before?: (i: number) => Promise<void> | void; args?: string[]; env?: Record<string, string>; hold?: boolean } = {}) => {
      const s = await runSession({
        env: o.env ?? env,
        cwd,
        turns,
        args: o.args,
        beforeTurn: o.before,
        timeoutMs: 180000,
        ...(o.hold ? { holdUntil: (ev: Rec[]) => ev.some((e) => e.type === "system" && e.subtype === "hook_response" && e.hook_event === "SubagentStop"), holdMs: 180000 } : {}),
      });
      const { hookCalls } = await saveSession(sb, arm, s);
      if (s.timedOut && s.held !== true) throw new Error(`harness: session timed out (${arm})`);
      const last = s.results[s.results.length - 1];
      if (!last) throw new Error(`harness: no result event (${arm})`);
      if (last.is_error === true) throw new Error(`harness: session is_error (${arm}, ${String(last.subtype)})`);
      return { events: s.events, arrivals: s.arrivals, hookCalls };
    };
    const worktrees = async (arm: string) => {
      const r = await runToEnd("git", ["worktree", "list", "--porcelain"], { os: { ...realOs(), cwd: sb.project }, env: sandboxEnv(sb, process.platform) });
      await writeFileAtomic(join(sb.fixtures, `${arm}.worktrees.txt`), r.stdout);
      return r.stdout;
    };
    // Free arms: write the agent file before turn 1, then probe every 500 ms until the init lists it.
    const free = async (arm: string, cwd: string, n: number): Promise<Free> => {
      let stamp = 0;
      const dir = join(cwd, ".claude", "agents");
      const r = await session(arm, cwd, Array(n + 1).fill(PROBE) as string[], {
        before: async (i) => {
          if (i === 1) {
            await mkdir(dir, { recursive: true });
            await write(dir, arm);
            stamp = performance.now();
          } else if (i > 1) await sleep(500);
        },
      });
      return { name: nm(arm), events: r.events, arrivals: r.arrivals, stamp };
    };
    const absent = await free("absent", absentProject, 30);
    const fine = await free("fine", sb.project, 30);
    const d: JudgeInput["d"] = [];
    let opt: Arm | undefined;
    let baked: Arm | undefined;
    let background: Arm | undefined;
    if (paid) {
      for (const s of SWEEP) {
        let mutatedAt = 0;
        const r = await session(`d${s}`, sb.project, [PROBE, ask(nm(`d${s}`))], {
          args: tools,
          before: async (i) => {
            if (i !== 1) return;
            await write(agents, `d${s}`);
            mutatedAt = Date.now();
            await sleep(s * 1000);
          },
        });
        d.push({ name: nm(`d${s}`), events: r.events, hookCalls: r.hookCalls, targetS: s, mutatedAt });
      }
      await write(agents, "opt");
      const o = nm("opt");
      const r = await session("opt", sb.project, [ask(o, undefined, { model: "sonnet" }), ask(o, undefined, { effort: "low" }), ask(o, undefined, { effort: "high" }), ask(o), ask(o, ISO_SUB, { isolation: "worktree" })], { args: tools });
      opt = { name: o, events: r.events, hookCalls: r.hookCalls, worktrees: await worktrees("opt") };
      if (Object.values(optionVerdicts(opt).verdicts).includes("no-go")) {
        await writeFileAtomic(join(agents, `${nm("baked")}.md`), `---\nname: ${nm("baked")}\ndescription: Loadout S3 probe agent\nmodel: sonnet\neffort: high\nisolation: worktree\n---\nDo exactly what the prompt says, nothing else.\n`);
        const b = await session("baked", sb.project, [ask(nm("baked"), ISO_SUB)], { args: tools });
        baked = { name: nm("baked"), events: b.events, hookCalls: b.hookCalls, worktrees: await worktrees("baked") };
      }
      if (run === 1) {
        const bgEnv = { ...env };
        delete bgEnv.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS;
        const g = await session("background", sb.project, [ask(o)], { args: tools, env: bgEnv, hold: true });
        background = { name: o, events: g.events, hookCalls: g.hookCalls };
      }
    }
    const ns = await session("newSession", sb.project, [PROBE]);
    return judge({ absent, fine, d, newSession: { name: nm("fine"), events: ns.events }, opt, baked, background });
  },
  summarize(outcomes) {
    const n = (o: RunOutcome) => o.numbers as { verdicts: Record<string, Verdict>; fallbackVerdicts?: Record<string, Verdict> };
    const fb = outcomes.map((o) => n(o).fallbackVerdicts).filter((x): x is Record<string, Verdict> => !!x);
    return {
      numbers: {
        verdicts: aggregateByKey(outcomes.map((o) => n(o).verdicts)),
        ...(fb.length ? { fallbackVerdicts: aggregateByKey(fb) } : {}),
        overall: aggregate(outcomes.map((o) => o.verdict)),
      },
    };
  },
};
