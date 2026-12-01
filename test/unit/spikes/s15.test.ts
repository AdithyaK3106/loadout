import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { realOs } from "../../../src/platform/paths";
import { runToEnd } from "../../../src/platform/spawn";
import { judge, mergeBack, parallelOf, type Git, type MergeResult, type Pair } from "../../spikes/s15";

type Rec = Record<string, unknown>;
const fx = (n: string) => fs.readFileSync(new URL(`./fixtures/s15/${n}`, import.meta.url), "utf8");
const jsonl = (n: string): Rec[] => fx(n).split("\n").filter(Boolean).map((l) => JSON.parse(l));
const parse = (s: unknown): Rec => JSON.parse(String(s));

// Two phase calls derived from the one real S3 isolation record (real shapes, ids and paths swapped for the second call).
const realPost = jsonl("s3-opt.hooks.jsonl").filter((h) => h.event === "PostToolUse").at(-1)!;
const realStart = jsonl("s3-opt.hooks.jsonl").filter((h) => h.event === "SubagentStart").at(-1)!;
const realStop = jsonl("s3-opt.hooks.jsonl").filter((h) => h.event === "SubagentStop").at(-1)!;
const realUse = jsonl("s3-opt.stream.jsonl").flatMap((e) => (e.message as Rec | undefined)?.content as Rec[] ?? []).find((b) => b.type === "tool_use" && (b.input as Rec).isolation === "worktree")!;
const PROJECT = "<SANDBOX>/project";

function arm(opts: { sameMessage?: boolean; overlap?: boolean; samePath?: boolean }) {
  const ps = parse(realPost.stdin);
  const tr = ps.tool_response as Rec;
  const events: Rec[] = [];
  const hookCalls: Rec[] = [{ event: "PreToolUse", ts: realPost.ts, stdin: JSON.stringify({ tool_name: "Agent", cwd: PROJECT }) }];
  const t0 = Date.parse(String(realStart.ts));
  for (const k of [0, 1]) {
    const id = `${realUse.id}-${k}`;
    const agentId = `${tr.agentId}${k}`;
    const wt = opts.samePath ? String(tr.worktreePath) : `${tr.worktreePath}${k}`;
    events.push({ type: "assistant", parent_tool_use_id: null, message: { id: opts.sameMessage === false ? `msg${k}` : "msg0", content: [{ type: "tool_use", id, name: "Agent", input: realUse.input }] } });
    const off = opts.overlap === false ? k * 10000 : k * 100;
    hookCalls.push(
      { ...realStart, ts: new Date(t0 + off).toISOString(), stdin: JSON.stringify({ ...parse(realStart.stdin), agent_id: agentId }) },
      { ...realStop, ts: new Date(t0 + off + 5000).toISOString(), stdin: JSON.stringify({ ...parse(realStop.stdin), agent_id: agentId }) },
      { ...realPost, stdin: JSON.stringify({ ...ps, tool_use_id: id, tool_response: { ...tr, agentId, worktreePath: wt, worktreeBranch: `${tr.worktreeBranch}${k}` } }) },
    );
  }
  return { events, hookCalls };
}

const list = (n: number) => Array.from({ length: n }, (_, k) => `worktree /p${k}\nHEAD abc\nbranch refs/heads/x\n`).join("\n");
const mr = (o: Partial<MergeResult> = {}): MergeResult => ({
  items: [{ branch: "b0", committedByClaude: false, uncommitted: true, wtHead: "h", merged: true, code: 0 }, { branch: "b1", committedByClaude: false, uncommitted: true, wtHead: "h", merged: true, code: 0 }],
  conflict: false, conflictStatus: "", merged: { "a.txt": "N1\n", "b.txt": "N2\n" }, finalList: list(1), ...o,
});
const pair = (a: ReturnType<typeof arm>, merge = mr()): Pair => ({ ...a, worktrees: fx("s3-opt.worktrees.txt"), mainBefore: "", mainAfter: "", merge, nonces: { "a.txt": "N1", "b.txt": "N2" }, baseHead: "h" });
const conflictMerge = () => mr({ items: [mr().items[0]!, { ...mr().items[1]!, merged: false, code: 1 }], conflict: true, conflictStatus: "UU shared.txt\n" });
const run = (o: Parameters<typeof arm>[0] = {}, p1 = mr(), p2 = conflictMerge()) => judge({ pair1: pair(arm(o), p1), pair2: pair(arm(o), p2) });

describe("S15 judge on the real S3 worktree record", () => {
  test("same message and overlapping intervals: all go", () => {
    expect(run().numbers).toMatchObject({ verdicts: { parallel: "go", isolated: "go", mergeClean: "go", conflictDetected: "go", cleanup: "go" } });
  });
  test("same message, no overlap: parallel no-go", () => {
    expect(parallelOf(arm({ overlap: false })).verdict).toBe("no-go");
    expect(run({ overlap: false }).verdict).toBe("no-go");
  });
  test("different messages: harness error", () => {
    expect(() => run({ sameMessage: false })).toThrow("harness: model did not issue parallel calls");
  });
  test("equal worktree paths: isolated no-go", () => {
    expect(run({ samePath: true }).numbers).toMatchObject({ verdicts: { isolated: "no-go" } });
  });
  test("a nonce missing from the merged file: mergeClean no-go", () => {
    expect(run({}, mr({ merged: { "a.txt": "N1\n", "b.txt": "x\n" } })).numbers).toMatchObject({ verdicts: { mergeClean: "no-go" } });
  });
  test("clean second merge on the same-file pair: conflictDetected no-go", () => {
    expect(run({}, mr(), mr()).numbers).toMatchObject({ verdicts: { conflictDetected: "no-go" } });
  });
  test("cleanup: one worktree go, the real two-entry list no-go", () => {
    expect(run().numbers).toMatchObject({ verdicts: { cleanup: "go" } });
    expect(run({}, mr({ finalList: fx("s3-opt.worktrees.txt") })).numbers).toMatchObject({ verdicts: { cleanup: "no-go" } });
  });
});

describe("mergeBack on a real temp repo ($0)", () => {
  const setup = async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "s15-")));
    fs.writeFileSync(path.join(root, ".gitconfig"), "[user]\n\tname = t\n\temail = t@t.invalid\n");
    const git: Git = (cwd, ...args) => runToEnd("git", args, { os: { ...realOs(), cwd }, env: { HOME: root } });
    const proj = path.join(root, "proj");
    fs.mkdirSync(proj);
    for (const a of [["init"], ["add", "-A"]]) await git(proj, ...a);
    fs.writeFileSync(path.join(proj, "a.txt"), "base\n");
    fs.writeFileSync(path.join(proj, "b.txt"), "base\n");
    fs.writeFileSync(path.join(proj, "shared.txt"), "base\n");
    await git(proj, "add", "-A");
    await git(proj, "commit", "-m", "base");
    const wts = async (edits: [string, string][]) => {
      const items = [];
      for (const [k, [f, text]] of edits.entries()) {
        const wt = path.join(root, `wt${k}`);
        await git(proj, "worktree", "add", "-b", `br${k}`, wt);
        fs.writeFileSync(path.join(wt, f), text);
        items.push({ wt, branch: `br${k}` });
      }
      return items;
    };
    return { git, proj, wts };
  };
  test("different files: both lines land, one worktree left", async () => {
    const { git, proj, wts } = await setup();
    const m = await mergeBack(git, proj, await wts([["a.txt", "N1\n"], ["b.txt", "N2\n"]]), ["a.txt", "b.txt"]);
    expect(m.conflict).toBe(false);
    expect(m.merged).toEqual({ "a.txt": "N1\n", "b.txt": "N2\n" });
    expect(m.items.every((x) => x.uncommitted && !x.committedByClaude)).toBe(true);
    expect(m.finalList.split("\n").filter((l) => l.startsWith("worktree ")).length).toBe(1);
  });
  test("failed commit in a worktree throws instead of reporting a merge", async () => {
    const { git, proj, wts } = await setup();
    const items = await wts([["a.txt", "N1\n"]]);
    const failing: Git = (cwd, ...args) => (args[0] === "commit" ? Promise.resolve({ code: 1, stdout: "", stderr: "boom" }) : git(cwd, ...args));
    await expect(mergeBack(failing, proj, items, ["a.txt"])).rejects.toThrow("harness: git commit failed");
  });
  test("same line: conflict recorded, repo clean after abort", async () => {
    const { git, proj, wts } = await setup();
    const m = await mergeBack(git, proj, await wts([["shared.txt", "N1\n"], ["shared.txt", "N2\n"]]), ["shared.txt"]);
    expect(m.conflict).toBe(true);
    expect(m.conflictStatus).toContain("UU shared.txt");
    expect((await git(proj, "status", "--porcelain")).stdout).toBe("");
  });
});

describe("S15 judge on the real captured parallel pairs", () => {
  const real = (n: string): Pair => {
    const merge = JSON.parse(fx(`${n}.merge.json`)) as MergeResult;
    // The capture does not store the nonces; the merged file contents are what the spike checked them against.
    const nonces = Object.fromEntries(Object.entries(merge.merged).map(([f, c]) => [f, c.trim()]));
    return { events: jsonl(`${n}.stream.jsonl`), hookCalls: jsonl(`${n}.hooks.jsonl`), worktrees: fx(`${n}.worktrees.txt`), mainBefore: "", mainAfter: "", merge, nonces, baseHead: "h" };
  };
  test("pair1 and pair2 captures: parallel, isolated, mergeClean, conflictDetected, cleanup go", () => {
    const p1 = real("pair1");
    expect(Object.keys(p1.nonces).sort()).toEqual(["a.txt", "b.txt"]);
    const o = judge({ pair1: p1, pair2: real("pair2") });
    expect(o.numbers).toMatchObject({ verdicts: { parallel: "go", isolated: "go", mergeClean: "go", conflictDetected: "go", cleanup: "go" }, mainUntouched: true, committedByClaude: [false, false, false, false] });
    expect(JSON.stringify(o.numbers.branches)).toContain("worktree-agent-");
  });
  test("main project changed during the pair is isolated no-go", () => {
    const p1 = real("pair1");
    const o = judge({ pair1: { ...p1, mainAfter: "?? a.txt" }, pair2: real("pair2") });
    expect(o.numbers).toMatchObject({ verdicts: { isolated: "no-go" }, mainUntouched: false });
  });
  test("failed worktree remove or branch delete is cleanup no-go", () => {
    const p2 = real("pair2");
    const o = judge({ pair1: real("pair1"), pair2: { ...p2, merge: { ...p2.merge, cleanupFailed: ["branch x"] } } });
    expect(o.numbers).toMatchObject({ verdicts: { cleanup: "no-go" } });
  });
  test("real pair1 hooks with the second agent moved 1 minute later is parallel no-go", () => {
    const p = real("pair1");
    const stops = p.hookCalls.filter((h) => h.event === "SubagentStart" || h.event === "SubagentStop");
    const second = String(parse(stops.at(-1)!.stdin).agent_id);
    const hooks = p.hookCalls.map((h) => (stops.includes(h) && parse(h.stdin).agent_id === second ? { ...h, ts: new Date(Date.parse(String(h.ts)) + 60000).toISOString() } : h));
    expect(parallelOf({ events: p.events, hookCalls: hooks }).verdict).toBe("no-go");
    expect(parallelOf(p).verdict).toBe("go");
  });
});

test("S15 sandbox gitconfig (via gitProject) turns autocrlf off", async () => {
  const { SANDBOX_GITCONFIG } = await import("../../spikes/harness/sandbox");
  expect(SANDBOX_GITCONFIG).toContain("autocrlf = false");
});
