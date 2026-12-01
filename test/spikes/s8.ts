import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { writeFileAtomic } from "../../src/platform/fsx";
import { saveSession } from "./harness/fixtures";
import { aggregate, aggregateByKey, type Verdict } from "./harness/ledger";
import { cmdHook, installProbe, sandboxEnv } from "./harness/sandbox";
import { runSession, sessionCost } from "./harness/session";
import { hostProbe, type RunOutcome, type Spike } from "./harness/spike";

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

export type Kind = "paid" | "probe" | "reload";
export interface Sess { events: Rec[]; hookCalls: Rec[]; arrivals: number[]; kinds: Kind[] }
export interface JudgeInput { name: string; start: Sess; cont: Sess }

export const ask = (name: string): string =>
  `Call the Agent tool once with subagent_type "${name}", description "s8 probe" and prompt "Reply with exactly: ok". Do not use any other agent type or tool. Then reply done.`;

// A PostToolUse(Agent) record that is a finished foreground launch of this agent type (D-06: hook record only).
export function completedLaunch(rec: Rec, name: string): boolean {
  const s = parse(rec.stdin);
  return rec.event === "PostToolUse" && isAgent(s.tool_name) && obj(s.tool_input).subagent_type === name && obj(s.tool_response).status === "completed";
}

const listsName = (e: Rec | undefined, name: string): boolean => Array.isArray(e?.agents) && (e!.agents as unknown[]).some((a) => a === name || String(a).endsWith(":" + name));

// Index ranges [from, to) per turn: each turn ends at its result event.
function segments(events: Rec[]): [number, number][] {
  const out: [number, number][] = [];
  let from = 0;
  events.forEach((e, k) => {
    if (e.type === "result") {
      out.push([from, k + 1]);
      from = k + 1;
    }
  });
  return out;
}

interface Attempt { launched: boolean; note?: string }
function attempt(s: Sess, seg: [number, number], name: string, label: string): Attempt {
  const ev = s.events.slice(seg[0], seg[1]);
  const use = ev.flatMap(blocks).find((b) => b.type === "tool_use" && isAgent(b.name) && obj(b.input).subagent_type === name);
  if (!use) {
    if (ev.some((e) => e.type === "system" && e.subtype === "init" && listsName(e, name))) throw new Error(`harness: model did not call Agent (${label})`);
    return { launched: false, note: `${label}: agent not listed, model made no Agent call` };
  }
  const id = use.id;
  const hook = (event: string) => s.hookCalls.find((h) => h.event === event && parse(h.stdin).tool_use_id === id);
  const pre = hook("PreToolUse");
  const post = hook("PostToolUse");
  const tr = obj(parse(post?.stdin).tool_response);
  const errored = s.events.some((e) => e.type === "user" && blocks(e).some((b) => b.type === "tool_result" && b.tool_use_id === id && b.is_error === true));
  const started = s.hookCalls.some((h) => h.event === "SubagentStart" && parse(h.stdin).agent_type === name && (tr.agentId === undefined || parse(h.stdin).agent_id === tr.agentId));
  const ok = !!pre && !!post && completedLaunch(post, name) && started && !hook("PostToolUseFailure") && !errored;
  return { launched: ok, note: ok ? undefined : `${label}: Agent call failed (${hook("PostToolUseFailure") ? "PostToolUseFailure" : errored ? "tool_result is_error" : "no launch"})` };
}

const verdict = (a: Attempt[]): Verdict => (a.some((x) => x.launched) ? "go" : "no-go");

export function judge(i: JudgeInput): RunOutcome {
  const notes: string[] = [];
  const segS = segments(i.start.events);
  const segC = segments(i.cont.events);
  const idx = (k: Kind) => i.start.kinds.flatMap((x, n) => (x === k ? [n] : []));
  const paid = idx("paid");
  const run = (s: Sess, seg: [number, number][], n: number, label: string) => {
    const a = attempt(s, seg[n]!, i.name, label);
    if (a.note) notes.push(a.note);
    return a;
  };
  const verdicts: Record<string, Verdict> = {};
  if (paid.length) {
    const early = [run(i.start, segS, paid[0]!, "0s"), run(i.start, segS, paid[1]!, "10s")];
    verdicts.pickup = verdict(early);
    verdicts.reloadFallback = verdict([run(i.start, segS, paid[2]!, "after-reload")]);
    const cPaid = i.cont.kinds.indexOf("paid");
    verdicts.continueFallback = verdict([run(i.cont, segC, cPaid, "continue")]);
  } else notes.push("paid stage skipped (placeholder token)");
  const hookEnd = i.start.events.findIndex((e) => e.type === "system" && e.subtype === "hook_response" && e.hook_event === "SessionStart");
  const t0 = hookEnd < 0 ? NaN : i.start.arrivals[hookEnd]!;
  const sweep = segS.flatMap((seg, n) => {
    const k = i.start.events.findIndex((e, j) => j >= seg[0] && j < seg[1] && e.type === "system" && e.subtype === "init");
    return k < 0 ? [] : [{ turn: n, msAfterSessionStart: Math.round(i.start.arrivals[k]! - t0), listed: listsName(i.start.events[k], i.name) }];
  });
  const cInit = i.cont.events.find((e) => e.type === "system" && e.subtype === "init");
  // --continue starts from the earlier session's total, so the continue session's largest total is the whole run.
  const costUsd = Math.max(sessionCost(i.start.events), sessionCost(i.cont.events));
  return {
    verdict: Object.values(verdicts).includes("no-go") ? "no-go" : "go",
    notes,
    numbers: { verdicts, sweep, continueListed: listsName(cInit, i.name), costUsd },
  };
}

export const s8: Spike = {
  id: "S8",
  fallback: "ask for one `claude --continue` (ARCH §14 S8); cheaper: the user types /reload-plugins; proof in numbers.perRun[*].verdicts.continueFallback and reloadFallback",
  async prepare() {
    return { probe: await hostProbe(), numbers: {} };
  },
  async runOnce({ sb, probe, token }) {
    const paid = token !== "placeholder";
    const name = `lo-s8-${crypto.randomUUID().slice(0, 8)}`;
    await mkdir(join(sb.project, ".claude"), { recursive: true }); // agents/ stays absent until SessionStart
    const script = join(sb.root, "mk-agent.js");
    const dir = join(sb.project, ".claude", "agents");
    const file = join(dir, `${name}.md`);
    const body = `---\nname: ${name}\ndescription: Loadout S8 probe agent\nmodel: haiku\n---\nReply with exactly: ok\n`;
    await writeFileAtomic(script, `const fs = require("node:fs");\nfs.mkdirSync(${JSON.stringify(dir)}, { recursive: true });\nfs.writeFileSync(${JSON.stringify(file)}, ${JSON.stringify(body)});\n`);
    const agentHook = (ev: string) => [cmdHook(probe, sb.fixtures, ev, { matcher: "^(Agent|Task)$" })];
    await installProbe(sb, probe, {
      hooks: {
        SessionStart: [cmdHook(probe, sb.fixtures, "SessionStart"), { hooks: [{ type: "command", command: process.execPath, args: [script], timeout: 10 }] }],
        PreToolUse: agentHook("PreToolUse"),
        PostToolUse: agentHook("PostToolUse"),
        PostToolUseFailure: agentHook("PostToolUseFailure"),
        SubagentStart: [cmdHook(probe, sb.fixtures, "SubagentStart")],
      },
    });
    const env = sandboxEnv(sb, process.platform, token, { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1" });
    const tools = ["--allowedTools", "Agent", "Task"];
    const session = async (prefix: string, kinds: Kind[], args: string[], before: (k: Kind, n: number) => Promise<void> | void): Promise<Sess> => {
      const texts = kinds.map((k) => (k === "paid" ? ask(name) : k === "reload" ? "/reload-plugins" : "/list-agents"));
      const s = await runSession({ env, cwd: sb.project, turns: texts, args, persist: true, timeoutMs: 180000, beforeTurn: (n) => before(kinds[n]!, n) });
      const { hookCalls } = await saveSession(sb, prefix, s);
      if (s.timedOut) throw new Error(`harness: session timed out (${prefix})`);
      const last = s.results[s.results.length - 1];
      if (!last) throw new Error(`harness: no result event (${prefix})`);
      if (last.is_error === true) throw new Error(`harness: session is_error (${prefix}, ${String(last.subtype)})`);
      return { events: s.events, hookCalls, arrivals: s.arrivals, kinds };
    };
    const startKinds: Kind[] = paid
      ? ["paid", ...Array<Kind>(10).fill("probe"), "paid", "reload", "probe", "paid"]
      : [...Array<Kind>(11).fill("probe"), "reload", "probe"];
    const start = await session("start", startKinds, paid ? tools : [], async (k, n) => {
      if (k === "probe" && n > 0) await sleep(1000);
    });
    const cont = await session("continue", paid ? ["probe", "paid"] : ["probe"], ["--continue", ...(paid ? tools : [])], () => {});
    return judge({ name, start, cont });
  },
  summarize(outcomes) {
    const n = (o: RunOutcome) => o.numbers as { verdicts: Record<string, Verdict> };
    return { numbers: { verdicts: aggregateByKey(outcomes.map((o) => n(o).verdicts)), overall: aggregate(outcomes.map((o) => o.verdict)) } };
  },
};
