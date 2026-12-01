import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { saveSession } from "./harness/fixtures";
import { aggregateByKey, type Verdict } from "./harness/ledger";
import { cmdHook, installProbe, sandboxEnv } from "./harness/sandbox";
import { runSession, type SessionResult } from "./harness/session";
import { hostProbe, type RunOutcome, type Spike } from "./harness/spike";

type Rec = Record<string, unknown>;
export const VARIANTS = ["reportBack", "loop", "scheduled", "crossSession"] as const;
export type Variant = (typeof VARIANTS)[number];
type Input = { hookCalls: Rec[]; sessionId?: string } | "not run on win32";

const parse = (h: Rec): Rec => {
  try {
    const v = JSON.parse(String(h.stdin ?? "{}"));
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
};

export function fingerprint(baseline: Rec, machine: Rec): { status: "fingerprint" | "no-fingerprint"; extraKeys: string[]; tag?: string } {
  const extraKeys = Object.keys(machine).filter((k) => !(k in baseline));
  const tag = /^\s*<([a-z][\w-]*)[\s>]/i.exec(String(machine.prompt ?? ""))?.[1];
  return { status: extraKeys.length || tag ? "fingerprint" : "no-fingerprint", extraKeys, ...(tag ? { tag } : {}) };
}

type State = { lastSubagentStopMs?: number; cronPrompts: string[] };
type Reason = "wrapper" | "cron" | "timing" | null;

export function isMachinePrompt(prompt: string, at: number, s: State): Reason {
  if (/^\s*<(task-notification|cross-session-message)[\s>]/.test(prompt)) return "wrapper";
  // CronCreate input equals the fired prompt byte for byte in all fixtures
  if (s.cronPrompts.includes(prompt)) return "cron";
  // permissive reading of ARCH 7.1: the "no user-typed text after the wrapper" clause is not applied, so the timing verdict is the most generous one
  if (s.lastSubagentStopMs !== undefined && at - s.lastSubagentStopMs >= 0 && at - s.lastSubagentStopMs <= 3000) return "timing";
  return null;
}

// shortcut: session-blind (fixtures scrub session_id); the gateway keys this state per session_id
export function replay(records: Rec[]): { prompt: string; at: number; state: State; reason: Reason }[] {
  const state: State = { cronPrompts: [] };
  const rows: { prompt: string; at: number; state: State; reason: Reason }[] = [];
  for (const r of records) {
    const at = Date.parse(String(r.ts));
    const p = parse(r);
    if (r.event === "SubagentStop") state.lastSubagentStopMs = at;
    else if (r.event === "PostToolUse") {
      const prompt = (p.tool_input as Rec | undefined)?.prompt;
      if (p.tool_name === "CronCreate" && typeof prompt === "string") state.cronPrompts.push(prompt);
    } else if (r.event === "UserPromptSubmit") {
      const prompt = String(p.prompt ?? "");
      rows.push({ prompt, at, state: { ...state, cronPrompts: [...state.cronPrompts] }, reason: isMachinePrompt(prompt, at, state) });
    }
  }
  return rows;
}

export function fallbackVerdicts(sessions: { variant: Variant; records: Rec[] }[]): { timingFallback: Verdict; cronPromptFallback: Verdict } {
  const arms = { timing: { timingFallback: true, cronPrompts: false }, cron: { timingFallback: false, cronPrompts: true } };
  const run = (a: { timingFallback: boolean; cronPrompts: boolean }): Verdict => {
    let cronSessions = 0;
    for (const { variant, records } of sessions) {
      const rows = replay(records);
      // fixture convention: the last UserPromptSubmit is the machine prompt, earlier ones are typed
      for (const [i, r] of rows.entries()) {
        const caught = isMachinePrompt(r.prompt, r.at, { lastSubagentStopMs: a.timingFallback ? r.state.lastSubagentStopMs : undefined, cronPrompts: a.cronPrompts ? r.state.cronPrompts : [] }) !== null;
        const machine = i === rows.length - 1;
        if (machine && (variant === "loop" || variant === "scheduled")) {
          cronSessions++;
          if (!caught) return "no-go";
        } else if (!machine && caught) return "no-go";
      }
    }
    return cronSessions > 0 ? "go" : "no-go";
  };
  return { timingFallback: run(arms.timing), cronPromptFallback: run(arms.cron) };
}

export async function loadFixture(dir: string, variant: Variant): Promise<Rec[]> {
  const lines = async (f: string): Promise<Rec[]> => {
    try {
      return (await readFile(join(dir, f), "utf8")).split("\n").filter(Boolean).map((l) => JSON.parse(l) as Rec);
    } catch {
      return []; // missing file means nothing to read or derive
    }
  };
  const hooks = await lines(`${variant}.hooks.jsonl`);
  if (!hooks.some((h) => h.event === "PostToolUse" && parse(h).tool_name === "CronCreate")) {
    const stream = await lines(`${variant}.stream.jsonl`);
    const blocks = (e: Rec) => (((e.message as Rec | undefined)?.content as Rec[] | undefined) ?? []).filter((b) => b && typeof b === "object");
    for (const e of stream.filter((x) => x.type === "assistant")) {
      for (const b of blocks(e).filter((b) => b.type === "tool_use" && b.name === "CronCreate")) {
        const done = stream.find((x) => x.type === "user" && blocks(x).some((r) => r.type === "tool_result" && r.tool_use_id === b.id));
        const prompt = (b.input as Rec | undefined)?.prompt;
        if (done && typeof prompt === "string") hooks.push({ ts: done.timestamp, event: "PostToolUse", derived: "stream", stdin: JSON.stringify({ tool_name: "CronCreate", tool_input: { prompt } }) });
      }
    }
  }
  return hooks.sort((a, b) => Date.parse(String(a.ts)) - Date.parse(String(b.ts)));
}

export function judge(i: { variants: Partial<Record<Variant, Input>> }): RunOutcome {
  const notes: string[] = [];
  const variants: Partial<Record<Variant, Verdict>> = {};
  const variantDetail: Rec = {};
  let reportBackGapMs: number | undefined;
  for (const v of VARIANTS) {
    const inp = i.variants[v];
    if (inp === "not run on win32") {
      notes.push(`${v}: n/a on win32 (no tmux); -p arm only`);
      continue;
    }
    if (!inp) {
      variants[v] = "no-go";
      notes.push(`${v}: not run`);
      continue;
    }
    const ups = inp.hookCalls.filter((h) => h.event === "UserPromptSubmit" && (!inp.sessionId || parse(h).session_id === inp.sessionId));
    if (ups.length < 2) {
      variants[v] = "no-go";
      variantDetail[v] = { status: "unreachable-in-p" };
      notes.push(`${v}: unreachable in -p (try tmux, D-05)`);
      continue;
    }
    const machine = parse(ups[1]!);
    const f = fingerprint(parse(ups[0]!), machine);
    variants[v] = f.status === "fingerprint" ? "go" : "no-go";
    if (f.status === "no-fingerprint") notes.push(`${v}: no fingerprint, timing heuristic only`);
    variantDetail[v] = { status: f.status, extraKeys: f.extraKeys, tag: f.tag, promptHead: String(machine.prompt ?? "").slice(0, 200) };
    if (v === "reportBack") {
      const t2 = Date.parse(String(ups[1]!.ts));
      const stops = inp.hookCalls.map((h) => (h.event === "SubagentStop" ? Date.parse(String(h.ts)) : NaN)).filter((t) => t <= t2);
      if (stops.length && !Number.isNaN(t2)) reportBackGapMs = t2 - Math.max(...stops);
    }
  }
  const sessions = VARIANTS.flatMap((variant) => {
    const inp = i.variants[variant];
    return inp && inp !== "not run on win32" ? [{ variant, records: inp.hookCalls }] : [];
  });
  return {
    verdict: Object.values(variants).every((x) => x === "go") ? "go" : "no-go",
    notes,
    numbers: { variants, variantDetail, reportBackGapMs, verdicts: fallbackVerdicts(sessions) },
  };
}

const sessionId = (s: SessionResult) => s.events.find((e) => e.type === "system" && e.subtype === "init")?.session_id as string | undefined;
const ups2 = (events: Rec[]) => events.filter((e) => e.type === "system" && e.subtype === "hook_started" && e.hook_event === "UserPromptSubmit").length >= 2;

function check(variant: string, s: SessionResult) {
  if (s.timedOut && s.held !== true) throw new Error(`harness: ${variant} session timed out`);
  const last = s.results[s.results.length - 1];
  if (!last) throw new Error(`harness: ${variant} session had no result`);
  if (last.is_error === true) throw new Error(`harness: ${variant} session is_error (${String(last.subtype)})`);
}

async function registered(cfg: string, name: string): Promise<void> {
  for (let t = 0; t < 120; t++) {
    try {
      for (const f of await readdir(join(cfg, "sessions"))) {
        try {
          if (JSON.parse(await readFile(join(cfg, "sessions", f), "utf8")).name === name) return;
        } catch {} // half-written registry file
      }
    } catch {} // sessions dir not created yet
    await Bun.sleep(500);
  }
}

export const s4: Spike = {
  id: "S4",
  async prepare() {
    return { probe: await hostProbe(), numbers: {} };
  },
  fallback: "wrapper tag where present; cron-match (prompt equals an earlier CronCreate tool_input.prompt, seen via PostToolUse) for /loop and scheduled (ARCH §7.1); timing alone is not sufficient; proof in numbers.verdicts.cronPromptFallback and timingFallback",
  async runOnce({ sb, probe, token }) {
    await installProbe(sb, probe, {
      hooks: { UserPromptSubmit: [cmdHook(probe, sb.fixtures, "UserPromptSubmit")], SubagentStop: [cmdHook(probe, sb.fixtures, "SubagentStop")], PostToolUse: [cmdHook(probe, sb.fixtures, "PostToolUse", { matcher: "CronCreate" })] },
    });
    const env = sandboxEnv(sb, process.platform, token);
    const nonce = crypto.randomUUID().slice(0, 8);
    const base = { env, cwd: sb.project, holdUntil: ups2, holdMs: 180000 };
    const inputs: Partial<Record<Variant, Input>> = {};
    const single = async (v: Variant, turn: string, args: string[] = []) => {
      const s = await runSession({ ...base, turns: [turn], args });
      const { hookCalls } = await saveSession(sb, v, s);
      check(v, s);
      inputs[v] = { hookCalls };
    };
    await single("reportBack", `Use the Agent tool to start a general-purpose agent in the background with the prompt "Reply with exactly: rb-${nonce}". Do not wait for it. Reply "started" now.`, ["--allowedTools", "Agent", "Task"]);
    await single("loop", `/loop 1m Reply with exactly: tick-${nonce}`);
    // shortcut: CronCreate tool name unverified, plan 03-10 resolves it on the first live run
    await single("scheduled", `Use the CronCreate tool to schedule a one-time task that runs 1 minute from now with the prompt "Reply with exactly: cron-${nonce}". Then reply "scheduled".`, ["--allowedTools", "CronCreate"]);

    const name = `lo-recv-${nonce}`;
    // shortcut: --name in -p and the sessions registry under --no-session-persistence are unverified; a miss shows up as unreachable-in-p
    const recvDone = runSession({ ...base, turns: [`Reply with exactly: ready-${nonce}`], args: ["--name", name, "--settings", JSON.stringify({ crossSessionInbound: "accept" })] }).then(
      (s) => s,
      (e) => e as Error,
    );
    let send: SessionResult | undefined;
    let r: SessionResult | Error;
    try {
      await registered(sb.cfg, name); // continues after 60 s; the judge marks the variant unreachable
      send = await runSession({ env, cwd: sb.project, turns: [`Use the SendMessage tool to send the message "xs-${nonce}" to the session named ${name}. Then reply "sent".`], args: ["--allowedTools", "SendMessage"] });
    } finally {
      r = await recvDone; // receiver is always awaited so no stray session survives
    }
    if (r instanceof Error) throw r;
    const { hookCalls } = await saveSession(sb, "crossSession", r);
    await saveSession(sb, "crossSession-sender", send);
    check("crossSession", r);
    check("crossSession sender", send);
    inputs.crossSession = { hookCalls, sessionId: sessionId(r) };
    return judge({ variants: inputs });
  },
  summarize(outcomes) {
    return { numbers: { variants: aggregateByKey(outcomes.map((o) => o.numbers.variants as Record<string, Verdict>)), verdicts: aggregateByKey(outcomes.map((o) => o.numbers.verdicts as Record<string, Verdict>)) } };
  },
};
