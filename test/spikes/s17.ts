import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { writeFileAtomic } from "../../src/platform/fsx";
import { saveSession } from "./harness/fixtures";
import { aggregate, aggregateByKey, type Verdict } from "./harness/ledger";
import { cmdHook, installProbe, sandboxEnv } from "./harness/sandbox";
import { runSession, sessionCost as cost } from "./harness/session";
import { hostProbe, OS_INDEPENDENT, type RunOutcome, type Spike } from "./harness/spike";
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
const isAgent = (n: unknown) => n === "Agent" || n === "Task";

export const FAKE = "claude-opus-0-0"; // well-formed, nonexistent
const FRONT = "lo-s17-fake";
const OK = "lo-s17-ok";
const NOTE = "real entitlement errors (a real model the account lacks) may differ; not provoked, no account settings changed (D-12)";

// shortcut: regex from the 2.1.323 fixtures only, re-check on each Claude Code pin change
export const isModelUnavailable = (text: string): boolean =>
  /issue with the selected model|may not exist or you may not have access|error type model_not_found/i.test(text);

export const ask = (name: string, model?: string): string =>
  `Call the Agent tool once with subagent_type "${name}", description "s17 probe" and prompt "Reply with exactly: ok"${model ? `, model "${model}"` : ""}. Do not use any other agent type or tool. Then reply done.`;

export interface Arm { events: Rec[]; hookCalls: Rec[] }
export interface JudgeInput { list?: { events: Rec[]; stderr: string }; front?: Arm; env?: Arm; retry?: Arm }

const lists = (e: Rec | undefined, name: string): boolean => Array.isArray(e?.agents) && (e!.agents as unknown[]).some((a) => a === name || String(a).endsWith(":" + name));

export interface ArmOutcome { outcome: "error" | "switched" | "accepted"; errorText: string; toolResultText: string; resolvedModel: string | null; warning: string | null }

// Outcome of the first Agent call to this agent type; throws only when there was no call, or it neither failed nor launched.
export function armOutcome(a: Arm, name: string): ArmOutcome {
  const use = a.events.filter((e) => e.type === "assistant").flatMap(blocks).find((b) => b.type === "tool_use" && isAgent(b.name) && obj(b.input).subagent_type === name);
  if (!use) throw new Error("harness: no fake-model outcome (model made no Agent call)");
  const hook = (ev: string) => a.hookCalls.find((h) => h.event === ev && parse(h.stdin).tool_use_id === use.id);
  const fail = hook("PostToolUseFailure");
  const tr = a.events.filter((e) => e.type === "user").flatMap(blocks).find((b) => b.type === "tool_result" && b.tool_use_id === use.id);
  const c = tr?.content;
  const toolResultText = typeof c === "string" ? c : Array.isArray(c) ? (c as Rec[]).map((x) => String(x.text ?? "")).join("\n") : "";
  const warning = /This agent switched to[^"\\]*/.exec(JSON.stringify(a.events))?.[0] ?? null;
  const post = hook("PostToolUse");
  const resolved = String(obj(parse(post?.stdin).tool_response).resolvedModel ?? "");
  if (fail || tr?.is_error === true) return { outcome: "error", errorText: fail ? String(parse(fail.stdin).error ?? "") : toolResultText, toolResultText, resolvedModel: null, warning };
  if (post && completedLaunch(post, name)) {
    // Fake model launched as-is (or resolved to nothing): a real result, recorded as no-go, not a harness error.
    if (resolved && resolved !== FAKE) return { outcome: "switched", errorText: "", toolResultText, resolvedModel: resolved, warning };
    return { outcome: "accepted", errorText: "", toolResultText, resolvedModel: resolved || null, warning };
  }
  throw new Error("harness: no fake-model outcome");
}

const verdictOf = (o: ArmOutcome): Verdict => (o.outcome === "switched" || isModelUnavailable(o.errorText) ? "go" : "no-go");

export function judge(i: JudgeInput): RunOutcome {
  const verdicts: Record<string, Verdict> = {};
  const notes = [NOTE];
  const arms: Record<string, ArmOutcome> = {};
  for (const [k, a, name] of [["front", i.front, FRONT], ["env", i.env, OK]] as const) {
    if (!a) continue;
    arms[k] = armOutcome(a, name);
    verdicts[k] = verdictOf(arms[k]!);
  }
  if (!i.front) notes.push("paid stage skipped (placeholder token)");
  let fallbackVerdicts: Record<string, Verdict> | undefined;
  if (i.retry) {
    const ok = i.retry.hookCalls.some((h) => completedLaunch(h, OK) && obj(parse(h.stdin).tool_input).model === "sonnet");
    fallbackVerdicts = { retryNextModel: ok ? "go" : "no-go" };
  }
  const init = i.list?.events.find((e) => e.type === "system" && e.subtype === "init");
  const costByArm: Record<string, number> = {};
  for (const [k, a] of Object.entries({ list: i.list, front: i.front, env: i.env, retry: i.retry })) if (a) costByArm[k] = cost(a.events);
  const f = arms.front;
  return {
    verdict: Object.values(verdicts).includes("no-go") ? "no-go" : "go",
    notes,
    numbers: {
      verdicts,
      ...(fallbackVerdicts ? { fallbackVerdicts } : {}),
      outcome: Object.fromEntries(Object.entries(arms).map(([k, a]) => [k, a.outcome])),
      errorText: f?.errorText ?? null,
      toolResultText: f?.toolResultText ?? null,
      envErrorText: arms.env?.errorText ?? null,
      resolvedModel: Object.fromEntries(Object.entries(arms).map(([k, a]) => [k, a.resolvedModel])),
      requested: FAKE,
      warning: f?.warning ?? arms.env?.warning ?? null,
      listedAtLoad: lists(init, FRONT),
      startupWarning: i.list?.stderr.trim().slice(0, 500) || null,
      costUsd: Object.values(costByArm).reduce((s, x) => s + x, 0),
      costByArm,
    },
  };
}

const agentFile = (name: string, model: string) => `---\nname: ${name}\ndescription: Loadout S17 probe agent\nmodel: ${model}\n---\nReply with exactly: ok\n`;

export const s17: Spike = {
  osIndependent: OS_INDEPENDENT,
  id: "S17",
  fallback: "any Agent launch error: retry once with the next model down (opus, sonnet, haiku); proof in numbers.fallbackVerdicts.retryNextModel",
  async prepare() {
    return { probe: await hostProbe(), numbers: {} };
  },
  async runOnce({ sb, probe, token }) {
    const paid = token !== "placeholder";
    const agents = join(sb.project, ".claude", "agents");
    await mkdir(agents, { recursive: true });
    await writeFileAtomic(join(agents, `${FRONT}.md`), agentFile(FRONT, FAKE));
    await writeFileAtomic(join(agents, `${OK}.md`), agentFile(OK, "haiku"));
    const hook = (ev: string) => [cmdHook(probe, sb.fixtures, ev, { matcher: "^(Agent|Task)$" })];
    await installProbe(sb, probe, {
      hooks: {
        PreToolUse: hook("PreToolUse"),
        PostToolUse: hook("PostToolUse"),
        PostToolUseFailure: hook("PostToolUseFailure"),
        SubagentStart: [cmdHook(probe, sb.fixtures, "SubagentStart")],
        SubagentStop: [cmdHook(probe, sb.fixtures, "SubagentStop")],
      },
    });
    const base = { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1" };
    const env = sandboxEnv(sb, process.platform, token, base);
    const tools = ["--allowedTools", "Agent", "Task"];
    // Tool errors are the expected evidence here; only timeout, no result or a session-level error is a harness error.
    const session = async (arm: string, turns: string[], e: Record<string, string>, args?: string[]) => {
      const s = await runSession({ env: e, cwd: sb.project, turns, args, timeoutMs: 180000 });
      const { hookCalls } = await saveSession(sb, arm, s);
      if (s.timedOut) throw new Error(`harness: session timed out (${arm})`);
      const last = s.results[s.results.length - 1];
      if (!last) throw new Error(`harness: no result event (${arm})`);
      if (last.is_error === true) throw new Error(`harness: session is_error (${arm}, ${String(last.subtype)})`);
      return { events: s.events, hookCalls, stderr: s.stderr };
    };
    const saveError = async (arm: string, a: Arm, name: string) => {
      const o = armOutcome(a, name);
      await writeFileAtomic(join(sb.fixtures, `${arm}.error.txt`), `PostToolUseFailure error:\n${o.errorText}\n\ntool_result content:\n${o.toolResultText}\n`);
      return o;
    };
    const l = await session("list", ["/list-agents"], env);
    if (!paid) return judge({ list: l });
    const front = await session("front", [ask(FRONT)], env, tools);
    const fo = await saveError("front", front, FRONT);
    const envArm = await session("env", [ask(OK, "opus")], sandboxEnv(sb, process.platform, token, { ...base, ANTHROPIC_DEFAULT_OPUS_MODEL: FAKE }), tools);
    const eo = await saveError("env", envArm, OK);
    let retry: Arm | undefined;
    if ([fo, eo].some((o) => o.outcome === "error" && !isModelUnavailable(o.errorText))) retry = await session("retry", [ask(FRONT), ask(OK, "sonnet")], env, tools);
    return judge({ list: l, front, env: envArm, retry });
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
