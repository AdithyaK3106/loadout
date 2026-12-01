import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import { ask, bakedVerdicts, judge, optionVerdicts, type Arm, type Free } from "../../spikes/s3";

type Rec = Record<string, unknown>;
// Real Agent records: S10 (completed and async_launched) and S8 (not found), captured on Claude Code 2.1.323, unedited (D-07).
const jsonl = (n: string): Rec[] => fs.readFileSync(new URL(`./fixtures/s8/${n}`, import.meta.url), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const parse = (s: unknown): Rec => JSON.parse(String(s));

// An Arm around one real S10 PostToolUse(Agent) + SubagentStop. S10 never installed PreToolUse/SubagentStart, so those two are derived from the real ids.
function s10Arm(file: string, input: Rec = {}, stopEffort?: "keep" | "strip"): Arm {
  const hooks = jsonl(file);
  const post = hooks.find((h) => h.event === "PostToolUse")!;
  const ps = parse(post.stdin);
  const tool_input = { ...(ps.tool_input as Rec), ...input };
  const id = ps.tool_use_id as string;
  const tr = ps.tool_response as Rec;
  const stop = hooks.find((h) => h.event === "SubagentStop")!;
  const ss = parse(stop.stdin);
  if (stopEffort === "strip") delete ss.effort;
  return {
    name: "general-purpose",
    events: [{ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "tool_use", id, name: "Agent", input: tool_input }] } }],
    hookCalls: [
      { event: "PreToolUse", ts: post.ts, stdin: JSON.stringify({ tool_use_id: id, tool_name: "Agent", tool_input, cwd: "<SANDBOX>/project" }) },
      { event: "SubagentStart", ts: post.ts, stdin: JSON.stringify({ agent_type: "general-purpose", agent_id: tr.agentId }) },
      { ...post, stdin: JSON.stringify({ ...ps, tool_input }) },
      { ...stop, stdin: JSON.stringify(ss) },
    ],
    worktrees: "",
  };
}
const free = (name: string): Free => ({ name, events: [], arrivals: [], stamp: 0 });
const base = { absent: free("a"), fine: free("f"), newSession: { name: "f", events: [] } };

describe("S3 judge on real S10/S8 Agent payloads", () => {
  test("real S8 not-found launch is not launched (d-arm pickup no-go)", () => {
    const hooks = jsonl("start.hooks.jsonl");
    expect(JSON.stringify(hooks)).toContain("not found");
    const events = jsonl("start.stream.jsonl");
    const name = /lo-s8-[0-9a-f]{8}/.exec(JSON.stringify(events))![0];
    const o = judge({ ...base, d: [{ name, events, hookCalls: hooks, targetS: 0, mutatedAt: 0 }] });
    expect(o.numbers).toMatchObject({ verdicts: { pickup: "no-go" }, delays: [{ targetS: 0, launched: false }] });
  });
  test("real S10 foreground record (resolvedModel haiku) as the model call is model no-go", () => {
    const a = s10Arm("s10-foreground.hooks.jsonl", { model: "sonnet" });
    expect(String(JSON.stringify(a.hookCalls))).toContain("haiku");
    expect(optionVerdicts(a).verdicts.model).toBe("no-go");
  });
  test("real S10 default async_launched record is not a completed launch", () => {
    const a = s10Arm("s10-default.hooks.jsonl");
    expect(bakedVerdicts(a)).toMatchObject({ bakedModel: "no-go", bakedEffort: "no-go", bakedIsolation: "no-go" });
  });
  test("SubagentStop without effort is effort no-go with a note", () => {
    const a = s10Arm("s10-foreground.hooks.jsonl", { effort: "low" }, "strip");
    const o = optionVerdicts(a);
    expect(o.verdicts.effort).toBe("no-go");
    expect(o.notes).toContain("effort not visible in SubagentStop");
  });
  test("a model call whose tool_input lacks model throws a harness error", () => {
    const a = s10Arm("s10-foreground.hooks.jsonl");
    expect(() => judge({ ...base, d: [], opt: a })).toThrow("harness: model did not pass model");
  });
  test("baked haiku resolvedModel is bakedModel no-go (a failed fallback is never a proof)", () => {
    expect(bakedVerdicts(s10Arm("s10-foreground.hooks.jsonl")).bakedModel).toBe("no-go");
  });
  test("prompt builder names the option", () => {
    expect(ask("x", "y", { effort: "low" })).toContain('effort "low"');
  });
});

// Real paid capture on Claude Code 2.1.323 (fixtures/s3): options session, d2 (not picked up yet), d5 (launched), baked arm not needed (all options go).
const raw = (n: string) => fs.readFileSync(new URL(`./fixtures/s3/${n}`, import.meta.url), "utf8");
const lines = (n: string): Rec[] => raw(n).split("\n").filter(Boolean).map((l) => JSON.parse(l));
const arm = (p: string, name?: string): Arm => {
  const events = lines(`${p}.stream.jsonl`);
  const hookCalls = lines(`${p}.hooks.jsonl`);
  return { name: name ?? /lo-s3-[0-9a-f]{8}-\w+/.exec(raw(`${p}.hooks.jsonl`))![0], events, hookCalls, worktrees: fs.existsSync(new URL(`./fixtures/s3/${p}.worktrees.txt`, import.meta.url)) ? raw(`${p}.worktrees.txt`) : undefined };
};

describe("S3 judge on real option payloads", () => {
  test("options session: model, effort and isolation read from real payloads", () => {
    const o = optionVerdicts(arm("opt"));
    expect(o.missing).toEqual([]);
    expect(o.verdicts).toEqual({ model: "go", effort: "go", isolation: "go" });
    expect(o.detail).toMatchObject({ resolvedModel: "claude-sonnet-5-5", effortLow: "low", effortHigh: "high", baselineEffort: "medium" });
    // A4: the subagent's hook cwd is the worktree, which git lists.
    expect(String(o.detail.worktreePath)).toContain(".claude/worktrees/agent-");
    expect(o.detail.subagentCwd).toBe(o.detail.worktreePath);
  });
  test("effort stripped from the real SubagentStop reads as no-go", () => {
    const a = arm("opt");
    a.hookCalls = a.hookCalls.map((h) => (h.event === "SubagentStop" ? { ...h, stdin: JSON.stringify({ ...JSON.parse(String(h.stdin)), effort: undefined }) } : h));
    expect(optionVerdicts(a)).toMatchObject({ verdicts: { effort: "no-go" }, notes: ["effort not visible in SubagentStop"] });
  });
  test("worktree: no match in the list and no worktreePath is isolation no-go", () => {
    const a = arm("opt");
    a.hookCalls = a.hookCalls.map((h) => (h.event === "PostToolUse" && String(h.stdin).includes("worktreePath") ? { ...h, stdin: String(h.stdin).replace(/"worktreePath":"[^"]*",?/, "") } : h));
    a.worktrees = "";
    expect(optionVerdicts(a).verdicts.isolation).toBe("no-go");
  });
  test("d-arms: d2 failed (PostToolUseFailure), d5 launched, actualMs from the real PreToolUse ts", () => {
    const d2 = arm("d2");
    const d5 = arm("d5");
    const mk = (a: Arm, targetS: number) => ({ ...a, targetS, mutatedAt: Date.parse(String(a.hookCalls.find((h) => h.event === "PreToolUse")!.ts)) - 1000 });
    const o = judge({ ...base, d: [mk(d2, 2), mk(d5, 5)] });
    expect(o.numbers).toMatchObject({ verdicts: { pickup: "go" }, delays: [{ targetS: 2, launched: false, actualMs: 1000 }, { targetS: 5, launched: true, actualMs: 1000 }] });
  });
  test("baked verdicts read the first real call: sonnet go, medium effort no-go, no worktree no-go", () => {
    expect(bakedVerdicts(arm("opt"))).toEqual({ bakedModel: "go", bakedEffort: "no-go", bakedIsolation: "no-go" });
  });
});
