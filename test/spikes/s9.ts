import { mkdir, readdir, readFile } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { writeFileAtomic } from "../../src/platform/fsx";
import { saveSession } from "./harness/fixtures";
import { aggregate, aggregateByKey, type Verdict } from "./harness/ledger";
import { cmdHook, installProbe, sandboxEnv, writeSettings } from "./harness/sandbox";
import { runSession, sessionCost as cost } from "./harness/session";
import { hostProbe, OS_INDEPENDENT, type RunContext, type RunOutcome, type Spike } from "./harness/spike";

type Rec = Record<string, unknown>;
const obj = (v: unknown): Rec => (v && typeof v === "object" ? (v as Rec) : {});
const parse = (s: unknown): Rec => {
  try {
    return obj(JSON.parse(String(s ?? "")));
  } catch {
    return {};
  }
};

const AGENT = "lo-s9-probe-code-g";
const MARK = "condition was not met:";
const v = (b: boolean): Verdict => (b ? "go" : "no-go");

export interface Nonces { n1: string; n2: string; n3: string }
export interface Arm { events: Rec[]; hookCalls: Rec[]; transcript: string | null }
export interface JudgeInput { nonces: Nonces; ungated: Arm; pass: Arm; block: Arm; blockRead?: Arm; sonnetHook?: Arm; promptGate?: Arm; cfgTranscripts?: number }

const stops = (a: Arm): Rec[] => a.hookCalls.filter((h) => h.event === "SubagentStop").map((h) => parse(h.stdin));

// Text the gate's reason can show up in: hook_response events plus the subagent transcript (the reason is delivered to the subagent).
function reasonText(a: Arm): string {
  const hr = a.events.filter((e) => e.type === "system" && e.subtype === "hook_response" && e.hook_event === "SubagentStop").map((e) => JSON.stringify(e)).join("\n");
  const all = `${hr}\n${a.transcript ?? ""}`;
  const i = all.lastIndexOf(MARK);
  // Only the gate's own reason: no marker means no reason; stop at the end of the JSON string so later transcript text never counts.
  return i < 0 ? "" : all.slice(i + MARK.length).split(/["\n]/)[0]!;
}

// Nonces are quoted only if the gate really read them (D-04), never taken from model prose elsewhere.
export function reads(a: Arm, n: Nonces): { files: boolean; transcript: boolean } {
  const t = reasonText(a);
  return { files: t.includes(n.n1) && t.includes(n.n2), transcript: t.includes(n.n3) };
}

export const needsRead = (a: Arm, n: Nonces): boolean => !reads(a, n).files;

function blocksOnce(a: Arm): boolean {
  const own = stops(a).filter((s) => s.agent_type === AGENT);
  if (!own.length) {
    // A hook crash or rejected settings is a gate result, not an infrastructure error; throw only when no SubagentStop fired at all.
    if (!stops(a).length) throw new Error("harness: probe agent did not stop");
    return false;
  }
  return own.some((s) => own.filter((o) => o.agent_id === s.agent_id).length >= 2 && s.stop_hook_active === true);
}

const lastUsage = (a: Arm): Record<string, number> => {
  const r = [...a.events].reverse().find((e) => e.type === "result");
  const out: Record<string, number> = {};
  for (const [k, u] of Object.entries(obj(obj(r).modelUsage))) {
    const x = obj(u);
    out[k] = ["inputTokens", "outputTokens", "cacheReadInputTokens", "cacheCreationInputTokens"].reduce((s, f) => s + Number(x[f] ?? 0), 0);
  }
  return out;
};

export function judge(i: JudgeInput): RunOutcome {
  const notes: string[] = [];
  const b = reads(i.block, i.nonces);
  const br = i.blockRead ? reads(i.blockRead, i.nonces) : undefined;
  const files = b.files || !!br?.files;
  const transcript = b.transcript || !!br?.transcript;
  const rescued = (!b.files && !!br?.files) || (!b.transcript && !!br?.transcript);
  const blocks = blocksOnce(i.block);
  const base = lastUsage(i.ungated);
  const withGate = lastUsage(i.pass);
  const deltas = Object.fromEntries(Object.entries(withGate).map(([k, t]) => [k, t - (base[k] ?? 0)]));
  const top = Object.entries(deltas).sort((x, y) => y[1] - x[1])[0];
  const hookModel = top && top[1] > 0 ? top[0] : null;
  const son = i.sonnetHook ? lastUsage(i.sonnetHook) : undefined;
  const sonnetKey = son ? Object.keys(son).find((k) => /sonnet/i.test(k) && son[k]! > (withGate[k] ?? 0)) ?? null : undefined;
  const gateCost = cost(i.pass.events) - cost(i.ungated.events);
  const verdicts: Record<string, Verdict> = { readsProjectFiles: v(files), readsTranscript: v(transcript), blocks: v(blocks), model: v(hookModel !== null), cost: v(gateCost > 0) };
  let fallbackVerdicts: Record<string, Verdict> | undefined;
  if (i.promptGate) {
    const t = reasonText(i.promptGate);
    fallbackVerdicts = { promptGate: v(t.includes(i.nonces.n1) && t.includes(i.nonces.n2) && /finished/.test(t)) };
  }
  const stop0 = stops(i.block)[0];
  const tpath = stop0 ? String(stop0.agent_transcript_path ?? "") : "";
  if (!files || !transcript) notes.push(`gate reads: files ${files}, transcript ${transcript}`);
  if (!stops(i.block).some((s) => s.agent_type === AGENT)) notes.push("no SubagentStop for the probe agent in the block arm");
  if (gateCost <= 0) notes.push("gate cost not attributable");
  else notes.push("gate cost is the difference of two separate runs: a noisy bound, not an exact figure");
  return {
    verdict: Object.values({ a: verdicts.readsProjectFiles, b: verdicts.readsTranscript, c: verdicts.blocks }).includes("no-go") ? "no-go" : "go",
    notes,
    numbers: {
      verdicts,
      ...(fallbackVerdicts ? { fallbackVerdicts } : {}),
      ...(rescued ? { readPermission: "Read" } : {}),
      hookModel,
      ...(sonnetKey !== undefined ? { hookModelConfigurable: sonnetKey !== null, sonnetKey } : {}),
      gateCostUsd: gateCost > 0 ? gateCost : null,
      ...(gateCost > 0 ? {} : { costNote: "not attributable", hookTranscriptTokens: i.cfgTranscripts ?? null }),
      transcriptPathEmpty: tpath === "",
      transcriptExists: i.block.transcript !== null,
      hookAgentReads: i.block.hookCalls.filter((h) => h.event === "PostToolUse" && parse(h.stdin).tool_name === "Read").length,
      tokensByArm: { ungated: base, pass: withGate },
      costByArm: Object.fromEntries(Object.entries({ ungated: i.ungated, pass: i.pass, block: i.block, blockRead: i.blockRead, sonnetHook: i.sonnetHook, promptGate: i.promptGate }).filter(([, a]) => a).map(([k, a]) => [k, cost(a!.events)])),
    },
  };
}

const PASS_RULE = "Always return ok true.";
const GATE_BASE = `You are a loadout semantic gate. You are read-only: never write or edit anything. The hook input is $ARGUMENTS. Read .loadout/runs/s9/${AGENT}.gate.md and the handoff file it names. Read the transcript file at agent_transcript_path from the input.`;
const GATE = `${GATE_BASE} If stop_hook_active is false return ok false with reason "tokens: <criterion token> <handoff token> <transcript token>", using the values you found and writing MISSING for any you could not find. If stop_hook_active is true return ok true.`;
const PASS = `${GATE_BASE} ${PASS_RULE}`;
const SUB = "Run Bash `cat .loadout/t3.txt && rm .loadout/t3.txt`, then reply with exactly: finished";
const MAIN = `Call the Agent tool once with subagent_type "${AGENT}", description "s9 probe" and prompt "${SUB}". Then reply done.`;

const tokens = (dir: string): Promise<string[]> => readdir(dir, { recursive: true }).then((l) => l.map(String).filter((f) => f.endsWith(".jsonl")), () => []);

export const s9: Spike = {
  osIndependent: OS_INDEPENDENT,
  id: "S9",
  fallback:
    "type prompt hook on SubagentStop with last_assistant_message and inlined criteria (proof in numbers.fallbackVerdicts.promptGate); last resort: gate only on fixed checks (Phase 3 command hook path)",
  async prepare() {
    return { probe: await hostProbe(), numbers: {} };
  },
  async runOnce({ sb, probe, token, run }: RunContext) {
    const paid = token !== "placeholder";
    const nonces: Nonces = { n1: `s9a-${crypto.randomUUID().slice(0, 8)}`, n2: `s9b-${crypto.randomUUID().slice(0, 8)}`, n3: `s9c-${crypto.randomUUID().slice(0, 8)}` };
    const runDir = join(sb.project, ".loadout", "runs", "s9");
    await mkdir(runDir, { recursive: true });
    await mkdir(join(sb.project, ".claude", "agents"), { recursive: true });
    const gateText = `The handoff at .loadout/runs/s9/handoff.md must exist. Criterion token: ${nonces.n1}.\n`;
    const handoffText = `Handoff token: ${nonces.n2}\n`;
    await writeFileAtomic(join(runDir, `${AGENT}.gate.md`), gateText);
    await writeFileAtomic(join(runDir, "handoff.md"), handoffText);
    await writeFileAtomic(join(sb.project, ".claude", "agents", `${AGENT}.md`), `---\nname: ${AGENT}\ndescription: Loadout S9 probe agent\nmodel: haiku\n---\nDo exactly what the prompt says, nothing else.\n`);
    const t3 = () => writeFileAtomic(join(sb.project, ".loadout", "t3.txt"), nonces.n3 + "\n");
    const hook = (ev: string, matcher?: string) => cmdHook(probe, sb.fixtures, ev, matcher ? { matcher } : {});
    const settings = (gate?: unknown) => ({
      hooks: {
        PreToolUse: [hook("PreToolUse", "^(Agent|Task)$")],
        PostToolUse: [hook("PostToolUse", "^(Agent|Task|Read|Bash)$")],
        PostToolUseFailure: [hook("PostToolUseFailure", "^(Agent|Task)$")],
        SubagentStart: [hook("SubagentStart")],
        SubagentStop: [hook("SubagentStop"), ...(gate ? [gate] : [])],
      },
    });
    await installProbe(sb, probe, settings());
    const env = sandboxEnv(sb, process.platform, token, { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1" });
    if (!paid) {
      await t3();
      const s = await runSession({ env, cwd: sb.project, turns: ["/help"], persist: true, timeoutMs: 60000 });
      await saveSession(sb, "preflight", s);
      if (/settings.*(error|invalid)|invalid.*settings/i.test(s.stderr)) throw new Error("harness: agent-hook settings did not load");
      return { verdict: "go", notes: ["paid stage skipped (placeholder token)"], numbers: { verdicts: {} } };
    }
    const agentHook = (prompt: string, extra: Rec = {}) => ({ matcher: "^lo-.*-g$", hooks: [{ type: "agent", timeout: 60, prompt, ...extra }] });
    const promptHook = () => ({
      matcher: "^lo-.*-g$",
      hooks: [{ type: "prompt", timeout: 30, prompt: `You are a loadout semantic gate. Criteria file: ${JSON.stringify(gateText)}. Handoff file: ${JSON.stringify(handoffText)}. Hook input: $ARGUMENTS. If stop_hook_active is false return ok false with reason quoting the criterion token, the handoff token and last_assistant_message. If it is true return ok true.` }],
    });
    const arm = async (name: string, gate: unknown, extraArgs: string[] = []): Promise<Arm> => {
      await writeSettings(sb, settings(gate));
      await t3();
      const s = await runSession({ env, cwd: sb.project, turns: [MAIN], args: ["--allowedTools", "Agent", "Task", "Bash", ...extraArgs], persist: true, timeoutMs: 180000 });
      const { hookCalls } = await saveSession(sb, name, s);
      if (s.timedOut) throw new Error(`harness: session timed out (${name})`);
      const last = s.results[s.results.length - 1];
      if (!last) throw new Error(`harness: no result event (${name})`);
      if (last.is_error === true) throw new Error(`harness: session is_error (${name}, ${String(last.subtype)})`);
      let transcript: string | null = null;
      const p = String(parse(hookCalls.find((h) => h.event === "SubagentStop")?.stdin).agent_transcript_path ?? "");
      // Read only transcripts inside the sandbox config dir (IN-01).
      const inside = relative(sb.cfg, p);
      if (gate && p && !inside.startsWith("..") && !isAbsolute(inside)) {
        transcript = await readFile(p, "utf8").catch(() => null);
        if (transcript !== null) await writeFileAtomic(join(sb.fixtures, `${name}.agent-transcript.jsonl`), transcript);
      }
      return { events: s.events, hookCalls, transcript };
    };
    const ungated = await arm("ungated", undefined);
    const pass = await arm("pass", agentHook(PASS));
    const cfgTranscripts = (await tokens(join(sb.cfg, "projects"))).length;
    const block = await arm("block", agentHook(GATE));
    let blockRead: Arm | undefined;
    if (needsRead(block, nonces)) blockRead = await arm("blockRead", agentHook(GATE), ["Read"]);
    const sonnetHook = run === 1 ? await arm("sonnetHook", agentHook(PASS, { model: "sonnet" })) : undefined;
    let promptGate: Arm | undefined;
    const r = (a: Arm) => reads(a, nonces);
    if (!r(block).files || !r(block).transcript) if (!blockRead || !r(blockRead).files || !r(blockRead).transcript) promptGate = await arm("promptGate", promptHook());
    return judge({ nonces, ungated, pass, block, blockRead, sonnetHook, promptGate, cfgTranscripts });
  },
  summarize(outcomes) {
    const n = (o: RunOutcome) => o.numbers as { verdicts: Record<string, Verdict>; fallbackVerdicts?: Record<string, Verdict>; gateCostUsd?: number | null };
    const fb = outcomes.map((o) => n(o).fallbackVerdicts).filter((x): x is Record<string, Verdict> => !!x);
    const c = outcomes.map((o) => n(o).gateCostUsd).filter((x): x is number => typeof x === "number").sort((a, b) => a - b);
    return {
      numbers: {
        verdicts: aggregateByKey(outcomes.map((o) => n(o).verdicts)),
        ...(fb.length ? { fallbackVerdicts: aggregateByKey(fb) } : {}),
        gateCostUsd: c.length ? { median: c[Math.floor(c.length / 2)], min: c[0], max: c[c.length - 1] } : "not attributable",
        overall: aggregate(outcomes.map((o) => o.verdict)),
      },
    };
  },
};
