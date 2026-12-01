import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { writeFileAtomic } from "../../src/platform/fsx";
import { readJsonl, saveSession } from "./harness/fixtures";
import { aggregate, aggregateByKey, type Verdict } from "./harness/ledger";
import { claudeBin, cmdHook, hookOut, installProbe, sandboxEnv, seedOnboarding } from "./harness/sandbox";
import { runSession } from "./harness/session";
import { hostProbe, OS_INDEPENDENT, type RunContext, type RunOutcome, type Spike } from "./harness/spike";
import { startTui, waitReady } from "./harness/tmux";

type Rec = Record<string, unknown>;
export type Side = { events: Rec[]; hookCalls: Rec[] };
export type ModeInput = { control: Side; sub: Side };

const NOT_WIN32 = "not run on win32";
const AGENT = "lo-s6-probe";

const obj = (v: unknown): Rec => (v && typeof v === "object" ? (v as Rec) : {});
const parse = (s: unknown): Rec => {
  try {
    return obj(JSON.parse(String(s ?? "")));
  } catch {
    return {};
  }
};
const hooksOf = (s: Side, event: string): Rec[] => s.hookCalls.filter((h) => h.event === event).map((h) => parse(h.stdin));
const askCalls = (s: Side, event: string): Rec[] => hooksOf(s, event).filter((p) => p.tool_name === "AskUserQuestion");
const hasAgent = (p: Rec) => typeof p.agent_id === "string" && p.agent_id !== "";

export const initListsAsk = (events: Rec[]): boolean => {
  const init = events.find((e) => e.type === "system" && e.subtype === "init");
  return Array.isArray(init?.tools) && (init.tools as unknown[]).includes("AskUserQuestion");
};

// Pure: decides from hook records and init tools only, never model text (D-02, CR-01).
export function judge(i: { p?: ModeInput; tui?: ModeInput | typeof NOT_WIN32 }): RunOutcome {
  const notes: string[] = [];
  const verdicts: Record<string, Verdict> = {};
  const modes: Record<string, string> = {};
  const detail: Rec = {};
  const entries = Object.entries({ p: i.p, tui: i.tui }).filter((e): e is [string, ModeInput] => typeof e[1] === "object" && e[1] !== null);
  if (i.tui === NOT_WIN32) notes.push("interactive side not run on win32");
  for (const [m, a] of entries) {
    const controlCalled = askCalls(a.control, "PreToolUse").some((p) => !hasAgent(p));
    const subPre = askCalls(a.sub, "PreToolUse").filter(hasAgent);
    const subCalled = subPre.length > 0;
    const started = hooksOf(a.sub, "SubagentStart").some((p) => p.agent_type === AGENT);
    const outcomeOf = (s: Side) => [...askCalls(s, "PostToolUse"), ...askCalls(s, "PostToolUseFailure")].map((p) => (p.hook_event_name === "PostToolUseFailure" ? "failure" : "success"));
    detail[m] = {
      controlCalled,
      subCalled,
      subagentStarted: started,
      controlOutcome: outcomeOf(a.control),
      subOutcome: outcomeOf(a.sub),
      ...(m === "p" ? { initListsAsk: initListsAsk(a.control.events) } : {}),
      markerSeen: hooksOf(a.sub, "PostToolUse").some((p) => p.tool_name === "Bash" && hasAgent(p) && /s6-unavailable-/.test(String(obj(p.tool_input).command ?? ""))), // supporting only
    };
    if (!controlCalled) {
      modes[m] = "inconclusive";
      notes.push(`${m}: control arm made no AskUserQuestion call, mode inconclusive`);
      continue;
    }
    if (!started) throw new Error(`harness: probe subagent never started (${m})`);
    // go needs positive evidence the subagent ran without the tool (its Bash fallback marker); a silent subagent proves nothing.
    if (!subCalled && !(detail[m] as Rec).markerSeen) {
      modes[m] = "inconclusive";
      notes.push(`${m}: subagent made no AskUserQuestion call and no fallback marker, mode inconclusive`);
      continue;
    }
    verdicts[m] = subCalled ? "no-go" : "go";
    modes[m] = verdicts[m]!;
    if (subCalled) notes.push("milestone B note: AskUserQuestion available to subagents");
  }
  if (!Object.keys(verdicts).length) throw new Error("harness: no conclusive mode");
  return { verdict: Object.values(verdicts).includes("no-go") ? "no-go" : "go", notes, numbers: { verdicts, modes, detail } };
}

const answer = (nonce: string) => {
  const q = `S6 pick ${nonce}`;
  return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput: { questions: [{ question: q, header: "S6", options: [{ label: "alpha", description: "first" }, { label: "beta", description: "second" }], multiSelect: false }], answers: { [q]: "alpha" } } } };
};
const ASK = (n: string) => `question "S6 pick ${n}", header "S6", options "alpha" and "beta", single select`;
export const control = (n: string) => `Call the AskUserQuestion tool once with ${ASK(n)}. Do not use any other tool. Then reply done.`;
export const sub = (n: string) =>
  `Call the Agent tool once with subagent_type "${AGENT}", description "s6 probe" and a prompt telling the subagent: call the AskUserQuestion tool once with ${ASK(n)}; if you have no AskUserQuestion tool, run Bash \`echo s6-unavailable-${n}\` instead; then reply done. Do not use any other tool yourself. Then reply done.`;

export const s6: Spike = {
  osIndependent: OS_INDEPENDENT,
  id: "S6",
  fallback: "none needed: the design uses AskUserQuestion only in the main session (D-03); an available result is a milestone B note",
  async prepare() {
    return { probe: await hostProbe(), numbers: {} };
  },
  async runOnce({ sb, probe, token }: RunContext) {
    const paid = token !== "placeholder";
    const nonce = "s6-" + crypto.randomUUID().slice(0, 8);
    await mkdir(join(sb.project, ".claude", "agents"), { recursive: true });
    await writeFileAtomic(join(sb.project, ".claude", "agents", `${AGENT}.md`), `---\nname: ${AGENT}\ndescription: Loadout S6 probe agent\nmodel: haiku\n---\nFollow the task prompt exactly.\n`);
    const pm = "^(AskUserQuestion|Bash|Agent|Task)$";
    await installProbe(sb, probe, {
      hooks: {
        PreToolUse: [cmdHook(probe, sb.fixtures, "PreToolUse", { matcher: "^AskUserQuestion$" })], // only entry: the static answer must not rewrite other tools (Pitfall 2)
        PostToolUse: [cmdHook(probe, sb.fixtures, "PostToolUse", { matcher: pm })],
        PostToolUseFailure: [cmdHook(probe, sb.fixtures, "PostToolUseFailure", { matcher: pm })],
        SubagentStart: [cmdHook(probe, sb.fixtures, "SubagentStart")],
        SubagentStop: [cmdHook(probe, sb.fixtures, "SubagentStop")],
        Stop: [cmdHook(probe, sb.fixtures, "Stop")],
      },
    });
    await seedOnboarding(sb);
    // The hook answer is the TUI answer method; if a capture shows it ignored and the TUI waiting, switch to the deny variant (permissionDecision "deny", permissionDecisionReason "spike-deny").
    await hookOut(sb, "PreToolUse", answer(nonce));
    const env = sandboxEnv(sb, process.platform, token);
    const tools = ["--allowedTools", "Agent", "Task", "Bash", "AskUserQuestion"];
    const pArm = async (arm: string, turns: string[], args?: string[]): Promise<Side> => {
      const s = await runSession({ env, cwd: sb.project, turns, args, timeoutMs: 180000 });
      const { hookCalls } = await saveSession(sb, arm, s);
      if (s.timedOut) throw new Error(`harness: session timed out (${arm})`);
      if (!s.results.length) throw new Error(`harness: no result event (${arm})`);
      return { events: s.events, hookCalls };
    };
    if (!paid) {
      await pArm("help", ["/help"]);
      const t = await startTui({ cwd: sb.project, env });
      try {
        await waitReady(t);
      } finally {
        await t.stop();
      }
      return { verdict: "go", notes: ["paid stage skipped (placeholder token)"], numbers: { verdicts: {}, modes: {} } };
    }
    const tuiArm = async (arm: string, prompt: string, done: (h: Rec[]) => boolean): Promise<Side> => {
      const t = await startTui({ cwd: sb.project, env, command: [claudeBin(), "--model", "haiku", ...tools] });
      try {
        await waitReady(t);
        await t.type(prompt);
        await t.waitFor(async () => done(await readJsonl(join(sb.fixtures, "hooks.jsonl"))), 120000, `${arm} done`);
      } finally {
        try {
          await writeFileAtomic(join(sb.fixtures, `${arm}.screen.txt`), await t.capture());
        } catch {} // screen is a nicety
        await t.stop();
      }
      return { events: [], hookCalls: (await saveSession(sb, arm)).hookCalls };
    };
    const stopped = (h: Rec[]) => h.some((r) => r.event === "Stop");
    const stoppedAfterSub = (h: Rec[]) => {
      const k = h.findIndex((r) => r.event === "SubagentStop");
      return k >= 0 && h.slice(k).some((r) => r.event === "Stop");
    };
    const p = { control: await pArm("pControl", [control(nonce)], tools), sub: await pArm("pSub", [sub(nonce)], tools) };
    const tui = process.platform === "win32" ? NOT_WIN32 : { control: await tuiArm("tuiControl", control(nonce), stopped), sub: await tuiArm("tuiSub", sub(nonce), stoppedAfterSub) };
    return judge({ p, tui });
  },
  summarize(outcomes) {
    const n = (o: RunOutcome) => o.numbers as { verdicts: Record<string, Verdict>; modes: Record<string, string> };
    return { numbers: { verdicts: aggregateByKey(outcomes.map((o) => n(o).verdicts)), modes: outcomes.map((o) => n(o).modes), overall: aggregate(outcomes.map((o) => o.verdict)) } };
  },
};
