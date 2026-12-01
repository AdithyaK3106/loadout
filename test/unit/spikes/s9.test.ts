import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import { judge, needsRead, type Arm, type JudgeInput } from "../../spikes/s9";

type Rec = Record<string, unknown>;
// Real SubagentStop record and real result event (with modelUsage) from S3 fixtures, one field changed per derived case (D-15).
const jsonl = (n: string): Rec[] => fs.readFileSync(new URL(`./fixtures/${n}`, import.meta.url), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const parse = (s: unknown): Rec => JSON.parse(String(s));
const realStop = jsonl("s3/opt.hooks.jsonl").find((h) => h.event === "SubagentStop")!;
const realResult = jsonl("s3/opt.stream.jsonl").filter((e) => e.type === "result").pop()!;
const N = { n1: "s9a-11111111", n2: "s9b-22222222", n3: "s9c-33333333" };
const AGENT = "lo-s9-probe-code-g";

const stop = (id: string, active: boolean): Rec => ({ ...realStop, stdin: JSON.stringify({ ...parse(realStop.stdin), agent_type: AGENT, agent_id: id, stop_hook_active: active, agent_transcript_path: "" }) });
const result = (usage: Record<string, number>, usd: number): Rec => ({
  ...realResult,
  total_cost_usd: usd,
  modelUsage: Object.fromEntries(Object.entries(usage).map(([k, t]) => [k, { inputTokens: t, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 }])),
});
const resp = (output: string): Rec => ({ type: "system", subtype: "hook_response", hook_event: "SubagentStop", output });
const arm = (o: { usage?: Record<string, number>; usd?: number; reason?: string; stops?: Rec[]; transcript?: string | null } = {}): Arm => ({
  events: [...(o.reason ? [resp(`Agent hook condition was not met: ${o.reason}`)] : []), result(o.usage ?? { "claude-haiku-5-5": 100 }, o.usd ?? 0.01)],
  hookCalls: o.stops ?? [stop("a1", false), stop("a1", true)],
  transcript: o.transcript ?? null,
});
const ok = `tokens: ${N.n1} ${N.n2} ${N.n3}`;
const input = (over: Partial<JudgeInput> = {}): JudgeInput => ({
  nonces: N,
  ungated: arm({ stops: [stop("a1", false)] }),
  pass: arm({ usage: { "claude-haiku-5-5": 300 }, usd: 0.02 }),
  block: arm({ reason: ok }),
  ...over,
});
const verdicts = (i: JudgeInput) => (judge(i).numbers as { verdicts: Record<string, string> }).verdicts;

describe("S9 judge on real SubagentStop records", () => {
  test("reason quoting N1, N2, N3 is reads go, second stop with stop_hook_active is blocks go", () => {
    expect(verdicts(input())).toMatchObject({ readsProjectFiles: "go", readsTranscript: "go", blocks: "go" });
  });
  test("reason in the copied agent transcript counts", () => {
    expect(verdicts(input({ block: arm({ transcript: `{"text":"Agent hook condition was not met: ${ok}"}` }) }))).toMatchObject({ readsProjectFiles: "go", readsTranscript: "go" });
  });
  test("MISSING in place of N1 is readsProjectFiles no-go and needsRead", () => {
    const block = arm({ reason: `tokens: MISSING ${N.n2} ${N.n3}` });
    expect(verdicts(input({ block })).readsProjectFiles).toBe("no-go");
    expect(needsRead(block, N)).toBe(true);
  });
  test("one SubagentStop only is blocks no-go", () => {
    expect(verdicts(input({ block: arm({ reason: ok, stops: [stop("a1", false)] }) })).blocks).toBe("no-go");
  });
  test("blockRead rescuing the read gives readPermission Read", () => {
    const o = judge(input({ block: arm({ reason: "tokens: MISSING MISSING MISSING" }), blockRead: arm({ reason: ok }) }));
    expect(o.numbers).toMatchObject({ verdicts: { readsProjectFiles: "go", readsTranscript: "go" }, readPermission: "Read" });
  });
  test("pass arm with more haiku tokens is model go, sonnet-hook adds a sonnet key", () => {
    const o = judge(input({ sonnetHook: arm({ usage: { "claude-haiku-5-5": 300, "claude-sonnet-5-5": 50 } }) }));
    expect(o.numbers).toMatchObject({ verdicts: { model: "go" }, hookModel: "claude-haiku-5-5", hookModelConfigurable: true, sonnetKey: "claude-sonnet-5-5" });
  });
  test("positive cost delta is cost go with gateCostUsd", () => {
    const o = judge(input());
    expect((o.numbers as Rec).verdicts).toMatchObject({ cost: "go" });
    expect((o.numbers as { gateCostUsd: number }).gateCostUsd).toBeCloseTo(0.01);
  });
  test("zero delta is cost no-go, not attributable", () => {
    const o = judge(input({ pass: arm({ usd: 0.01 }) }));
    expect(o.numbers).toMatchObject({ verdicts: { cost: "no-go" }, costNote: "not attributable", gateCostUsd: null });
  });
  test("no SubagentStop at all throws a harness error", () => {
    expect(() => judge(input({ block: arm({ reason: ok, stops: [] }) }))).toThrow("harness: probe agent did not stop");
  });
  test("SubagentStop only for another agent is blocks no-go with a note, not a throw", () => {
    const o = judge(input({ block: arm({ reason: ok, stops: [{ ...realStop }] }) }));
    expect((o.numbers as { verdicts: Rec }).verdicts).toMatchObject({ blocks: "no-go" });
    expect(o.notes.join()).toContain("no SubagentStop for the probe agent");
  });
  test("marker absent: nonces elsewhere in the transcript do not count", () => {
    const block = arm({ transcript: `{"text":"cat output ${N.n1} ${N.n2} ${N.n3}"}` });
    expect(verdicts(input({ block }))).toMatchObject({ readsProjectFiles: "no-go", readsTranscript: "no-go" });
  });
  test("nonce after the reason in the same transcript does not count", () => {
    const block = arm({ transcript: `{"text":"Agent hook condition was not met: tokens: ${N.n1} ${N.n2} MISSING"}\n{"text":"${N.n3}"}` });
    expect(verdicts(input({ block })).readsTranscript).toBe("no-go");
  });
  test("promptGate fallback: reason with N1, N2 and last message is go, without is no-go", () => {
    const good = judge(input({ promptGate: arm({ reason: `${N.n1} ${N.n2} finished` }) }));
    const bad = judge(input({ promptGate: arm({ reason: "nothing" }) }));
    expect(good.numbers).toMatchObject({ fallbackVerdicts: { promptGate: "go" } });
    expect(bad.numbers).toMatchObject({ fallbackVerdicts: { promptGate: "no-go" } });
  });
});

// Real S9 capture (Claude Code 2.1.323, Haiku hook agent), scrubbed, unedited.
const text = (n: string) => fs.readFileSync(new URL(`./fixtures/s9/${n}`, import.meta.url), "utf8");
const real = (a: string): Arm => ({ events: jsonl(`s9/${a}.stream.jsonl`), hookCalls: jsonl(`s9/${a}.hooks.jsonl`), transcript: a === "ungated" ? null : text(`${a}.agent-transcript.jsonl`) });
const m = /(s9a-[0-9a-f]{8}) (s9b-[0-9a-f]{8}) (s9c-[0-9a-f]{8})/.exec(text("block.agent-transcript.jsonl"))!;
const RN = { n1: m[1]!, n2: m[2]!, n3: m[3]! };

describe("S9 judge on the real capture", () => {
  test("block arm: the gate read project files and the transcript, and blocked once", () => {
    const o = judge({ nonces: RN, ungated: real("ungated"), pass: real("pass"), block: real("block") });
    expect(o.numbers).toMatchObject({ verdicts: { readsProjectFiles: "go", readsTranscript: "go", blocks: "go", model: "go" }, hookModel: "claude-haiku-5-5", transcriptPathEmpty: false, transcriptExists: true });
  });
  test("real ungated and pass result events give the recorded model and cost verdicts", () => {
    const o = judge({ nonces: RN, ungated: real("ungated"), pass: real("pass"), block: real("block") });
    const c = (o.numbers as { costByArm: Record<string, number> }).costByArm;
    expect(o.numbers).toMatchObject({ verdicts: { cost: c.pass! - c.ungated! > 0 ? "go" : "no-go" } });
  });
  test("wrong nonces on the real block arm are reads no-go", () => {
    expect(verdicts({ nonces: { n1: "s9a-00000000", n2: "s9b-00000000", n3: "s9c-00000000" }, ungated: real("ungated"), pass: real("pass"), block: real("block") })).toMatchObject({ readsProjectFiles: "no-go", readsTranscript: "no-go" });
  });
});

// Real runs from the first S9 record: run2's gate wrote MISSING for the transcript token, run1 quoted all three.
const realRun = (d: string, a: string): Arm => ({ events: jsonl(`${d}/${a}.stream.jsonl`), hookCalls: jsonl(`${d}/${a}.hooks.jsonl`), transcript: a === "ungated" ? null : text2(`${d}/${a}.agent-transcript.jsonl`) });
const text2 = (n: string) => fs.readFileSync(new URL(`./fixtures/${n}`, import.meta.url), "utf8");
const runVerdicts = (d: string) => {
  const t = text2(`${d}/block.agent-transcript.jsonl`);
  const n = (k: string) => new RegExp(`s9${k}-[0-9a-f]{8}`).exec(t)![0];
  return verdicts({ nonces: { n1: n("a"), n2: n("b"), n3: n("c") }, ungated: realRun(d, "ungated"), pass: realRun(d, "pass"), block: realRun(d, "block") });
};

describe("S9 judge on recorded runs with the CR-01 fix", () => {
  test("run2: gate reason says MISSING for the transcript token, readsTranscript is no-go", () => {
    expect(runVerdicts("s9-run2")).toMatchObject({ readsProjectFiles: "go", readsTranscript: "no-go", blocks: "go" });
  });
  test("run1: gate quoted all three tokens, readsTranscript is go", () => {
    expect(runVerdicts("s9-run1")).toMatchObject({ readsProjectFiles: "go", readsTranscript: "go", blocks: "go" });
  });
});
