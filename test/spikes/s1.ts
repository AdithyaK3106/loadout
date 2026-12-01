import { saveSession } from "./harness/fixtures";
import { aggregate, aggregateByKey, type Verdict } from "./harness/ledger";
import { cmdHook, hookOut, installProbe, mcpHook, sandboxEnv, writeSettings, type Settings } from "./harness/sandbox";
import { runSession } from "./harness/session";
import { hostProbe, type RunOutcome, type Spike } from "./harness/spike";
import { pct } from "./harness/startup";
import { HOOK_TOOLS } from "./probe/mcp";

type Rec = Record<string, unknown>;

export const EVENTS = ["UserPromptSubmit", "PreToolUse", "PostToolUse", "SubagentStart", "SubagentStop", "Stop"] as const;
type Ev = (typeof EVENTS)[number];

export function prompt(nonce: string): string {
  return `Do these three steps in order. 1) Use the Bash tool to run exactly: echo pre-${nonce} 2) Use the Agent tool with the general-purpose agent and the prompt "Reply with exactly: sub-${nonce}", and wait for its result. 3) Reply with exactly: done-${nonce}`;
}

const obj = (v: unknown): Rec => (v && typeof v === "object" ? (v as Rec) : {});
const str = (v: unknown): string => (typeof v === "string" ? v : "");

export function hookPairs(events: Rec[], arrivals: number[]): { event: string; hookId: string; ms: number }[] {
  const ends = new Map<string, number>();
  events.forEach((e, i) => {
    if (e.type === "system" && e.subtype === "hook_response") ends.set(String(e.hook_id), arrivals[i]!);
  });
  const out: { event: string; hookId: string; ms: number }[] = [];
  events.forEach((e, i) => {
    if (e.type !== "system" || e.subtype !== "hook_started") return;
    const end = ends.get(String(e.hook_id));
    if (end !== undefined) out.push({ event: String(e.hook_event), hookId: String(e.hook_id), ms: end - arrivals[i]! });
  });
  return out;
}

const TOOLISH = ["Bash", "Agent", "Task"];
const SUB = ["Agent", "Task"];
const parseStdin = (h: Rec): Rec => {
  try {
    return obj(JSON.parse(str(h.stdin)));
  } catch {
    return {};
  }
};
const jsonish = (v: unknown) => {
  if (v && typeof v === "object") return true;
  if (typeof v !== "string") return false;
  try {
    JSON.parse(v);
    return true;
  } catch {
    return false;
  }
};
const typeOf = (v: unknown) => (v === undefined ? "undefined" : Array.isArray(v) ? "array" : v === null ? "null" : typeof v);

export interface JudgeInput {
  nonce: string;
  model: { events: Rec[]; mcpCalls: Rec[]; hookCalls: Rec[] };
  latMcp: { events: Rec[]; arrivals: number[] };
  latCmd: { events: Rec[]; arrivals: number[] };
}

export function judge(i: JudgeInput): RunOutcome {
  const { events, mcpCalls, hookCalls } = i.model;
  const failures: string[] = [];
  const findings: string[] = [];

  const toolUses: string[] = [];
  for (const e of events) {
    if (e.type !== "assistant") continue;
    const c = obj(e.message).content;
    if (Array.isArray(c)) for (const b of c) if (obj(b).type === "tool_use") toolUses.push(str(obj(b).name));
  }
  const trigger = (ev: Ev) =>
    ev === "PreToolUse" || ev === "PostToolUse"
      ? toolUses.some((n) => TOOLISH.includes(n))
      : ev === "SubagentStart" || ev === "SubagentStop"
        ? toolUses.some((n) => SUB.includes(n))
        : true;
  for (const ev of EVENTS) if (!trigger(ev)) throw new Error(`harness: model did not make the call that triggers ${ev}`);

  const reached = (ev: Ev) => mcpCalls.find((m) => m.method === "tools/call" && obj(m.params).name === HOOK_TOOLS[ev]);
  const cmdFired = (ev: Ev) =>
    hookCalls.some((h) => h.event === ev && ((ev !== "PreToolUse" && ev !== "PostToolUse") || TOOLISH.includes(str(parseStdin(h).tool_name))));
  const args = (ev: Ev): Rec => obj(obj(reached(ev)?.params).arguments);

  const result = [...events].reverse().find((e) => e.type === "result");
  const denials = (Array.isArray(result?.permission_denials) ? (result!.permission_denials as unknown[]) : []).filter((d) => JSON.stringify(d).includes("_hook_"));

  const verdicts: Record<string, Verdict> = {};
  const notFired: string[] = [];
  const bad = (ev: Ev, note: string) => {
    verdicts[ev] = "no-go";
    failures.push(note);
  };
  const objectForm: Rec = { tool_input: undefined, tool_response: undefined };
  const sub: Rec = { string: false, missing: false, numberBool: false, nested: false, objectForm };

  for (const ev of EVENTS) {
    if (!reached(ev)) {
      if (!cmdFired(ev)) {
        notFired.push(ev);
        bad(ev, `${ev}: event did not fire (command hook also silent)`);
      } else {
        bad(ev, `${ev}: mcp_tool hook did not reach the probe${denials.length ? " (permission denied: " + JSON.stringify(denials) + ")" : ""}`);
      }
      continue;
    }
    const a = args(ev);
    let ok = true;
    if (ev === "UserPromptSubmit") {
      sub.string = str(a.prompt).includes(i.nonce);
      sub.missing = a.missing === "";
      sub.numberBool = a.n === 5 && a.b === true;
      sub.nested = str(obj(a.nested).p).includes(i.nonce) && Array.isArray(a.arr) && str(a.arr[0]).includes(i.nonce);
      ok = !!(sub.string && sub.missing && sub.numberBool && sub.nested);
    } else if (ev === "PreToolUse") {
      objectForm.tool_input = typeOf(a.tool_input);
      ok = jsonish(a.tool_input);
    } else if (ev === "PostToolUse") {
      objectForm.tool_response = typeOf(a.tool_response);
      ok = jsonish(a.tool_response);
    }
    if (ok) verdicts[ev] = "go";
    else bad(ev, `${ev}: substitution failed`);
  }

  const hookCallsVisibleToPreToolUse = hookCalls.some((h) => h.event === "PreToolUse" && str(parseStdin(h).tool_name).includes("_hook_"));

  const upsMs = (l: { events: Rec[]; arrivals: number[] }) => hookPairs(l.events, l.arrivals).filter((p) => p.event === "UserPromptSubmit").map((p) => p.ms);
  const mcpPairs = upsMs(i.latMcp);
  const cmdPairs = upsMs(i.latCmd);
  const warm = mcpPairs.slice(1);
  if (!warm.length || !cmdPairs.length) throw new Error("harness: no latency samples");
  const mcpWarmP95 = pct(warm, 95);
  const cmdP95 = pct(cmdPairs, 95);
  const latVerdict: Verdict = mcpWarmP95 <= cmdP95 ? "go" : "no-go";
  if (latVerdict === "no-go") failures.push(`latency: mcp_tool warm p95 ${mcpWarmP95} ms > command p95 ${cmdP95} ms`);
  if (mcpWarmP95 > 20) findings.push(`finding: mcp_tool warm p95 ${mcpWarmP95} ms exceeds the ARCH 8.3 _hook_prompt budget of 20 ms`);

  return {
    verdict: failures.length ? "no-go" : "go",
    notes: [...failures, ...findings],
    numbers: {
      events: verdicts,
      notFired,
      substitution: sub,
      hookCallsVisibleToPreToolUse,
      hookPermissionDenials: denials,
      latency: { verdict: latVerdict, mcpColdMs: mcpPairs[0], mcpWarmP50: pct(warm, 50), mcpWarmP95, cmdP50: pct(cmdPairs, 50), cmdP95, nMcpWarm: warm.length, nCmd: cmdPairs.length },
      agentToolName: toolUses.find((n) => SUB.includes(n)),
      costUsd: result?.total_cost_usd,
    },
  };
}

const LAT_TURNS = 21;
const HOOK_MATCHER = "^(Bash|Agent|Task)$"; // excludes _hook_* so mcp_tool hooks cannot recurse (T-03-17)

const latMcp = (): Settings => ({ hooks: { UserPromptSubmit: [mcpHook("_hook_prompt", { session_id: "${session_id}", prompt: "${prompt}" })] } });
const latCmd = (probe: string, dir: string): Settings => ({ hooks: { UserPromptSubmit: [cmdHook(probe, dir, "UserPromptSubmit")] } });
function modelSettings(probe: string, dir: string): Settings {
  const m: Record<string, unknown[]> = {
    UserPromptSubmit: [mcpHook("_hook_prompt", { session_id: "${session_id}", prompt: "${prompt}", missing: "${nope_not_a_field}", obj: "${tool_input}", n: 5, b: true, nested: { p: "${prompt}" }, arr: ["${prompt}"] })],
    PreToolUse: [mcpHook("_hook_pre_tool", { tool_name: "${tool_name}", tool_input: "${tool_input}", tool_use_id: "${tool_use_id}" }, { matcher: HOOK_MATCHER })],
    PostToolUse: [mcpHook("_hook_post_tool", { tool_name: "${tool_name}", tool_input: "${tool_input}", tool_response: "${tool_response}" }, { matcher: HOOK_MATCHER })],
    SubagentStart: [mcpHook("_hook_subagent_start", { agent_id: "${agent_id}", agent_type: "${agent_type}" })],
    SubagentStop: [mcpHook("_hook_subagent_stop", { agent_id: "${agent_id}", agent_type: "${agent_type}", agent_transcript_path: "${agent_transcript_path}" })],
    Stop: [mcpHook("_hook_stop", { session_id: "${session_id}" })],
  };
  for (const ev of EVENTS) m[ev]!.push(cmdHook(probe, dir, ev)); // unrestricted command logger: sees hook calls without recursion
  return { hooks: m };
}

export const s1: Spike = {
  id: "S1",
  async prepare() {
    return { probe: await hostProbe(), numbers: {} };
  },
  async runOnce({ sb, probe, token }) {
    const nonce = "s1-" + crypto.randomUUID().slice(0, 8);
    const env = sandboxEnv(sb, process.platform, token);
    const turns = Array.from({ length: LAT_TURNS }, (_, k) => `ping-${nonce}-${k}`);
    const lat = async (name: string, label: string) => {
      const s = await runSession({ env, cwd: sb.project, turns, timeoutMs: 60000 });
      await saveSession(sb, name, s);
      if (s.timedOut) throw new Error(`harness: latency session (${label}) timed out`);
      if (!s.results.length) throw new Error(`harness: latency session (${label}) had no result`); // block results are is_error, expected
      return { events: s.events, arrivals: s.arrivals };
    };
    await installProbe(sb, probe, latMcp());
    await hookOut(sb, "UserPromptSubmit", { decision: "block", reason: "loadout spike" });
    const latM = await lat("lat-mcp", "mcp_tool");
    await writeSettings(sb, latCmd(probe, sb.fixtures));
    const latC = await lat("lat-cmd", "command");
    await hookOut(sb, "UserPromptSubmit", undefined);
    await writeSettings(sb, modelSettings(probe, sb.fixtures));
    // No server-level mcp__probe allow rule: it would also allow _hook_* calls and hide the permission answer (T-03-19).
    const s = await runSession({
      env,
      cwd: sb.project,
      turns: [prompt(nonce)],
      args: ["--allowedTools", "Bash(echo *)", "Agent", "Task"],
      holdUntil: (ev) => {
        const k = ev.findIndex((e) => e.type === "system" && e.subtype === "hook_response" && e.hook_event === "SubagentStop");
        return k >= 0 && ev.slice(k).some((e) => e.type === "result");
      },
      holdMs: 180000,
    });
    const { mcpCalls, hookCalls } = await saveSession(sb, "model", s);
    if (s.timedOut && s.held !== true) throw new Error("harness: model session timed out");
    const last = s.results[s.results.length - 1];
    if (!last) throw new Error("harness: model session had no result");
    if (last.is_error === true) throw new Error(`harness: model session is_error (${String(last.subtype)})`);
    return judge({ nonce, model: { events: s.events, mcpCalls, hookCalls }, latMcp: latM, latCmd: latC });
  },
  summarize(outcomes) {
    const n = (o: RunOutcome) => o.numbers as { events: Record<string, Verdict>; notFired: string[]; latency: { verdict: Verdict } };
    return {
      numbers: {
        events: aggregateByKey(outcomes.map((o) => n(o).events)),
        notFired: [...new Set(outcomes.flatMap((o) => n(o).notFired))],
        latency: aggregate(outcomes.map((o) => n(o).latency.verdict)),
        facts: ["SessionStart at launch and Setup skip mcp_tool hooks (Claude Code hooks docs); loadout keeps a command hook for SessionStart (not tested here)"],
      },
    };
  },
  fallback:
    "command shim + IPC (PLAT-07, ARCH 4.7/8.13) for the events marked no-go in numbers.events that are not in numbers.notFired (D-02); events in numbers.notFired never fire, so the shim cannot help and the user decides; if only numbers.latency is no-go, the user decides",
};
