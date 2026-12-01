import { realpathSync } from "node:fs";
import { mkdir, appendFile } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { writeFileAtomic, writeJsonAtomic } from "../../src/platform/fsx";
import { realOs } from "../../src/platform/paths";
import { runToEnd } from "../../src/platform/spawn";
import { saveSession } from "./harness/fixtures";
import { aggregate, aggregateByKey, type Verdict } from "./harness/ledger";
import { cmdHook, gitProject, installProbe, sandboxEnv } from "./harness/sandbox";
import { runSession, sessionCost as cost } from "./harness/session";
import { hostProbe, type RunContext, type RunOutcome, type Spike } from "./harness/spike";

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
const v = (b: boolean): Verdict => (b ? "go" : "no-go");

export type Git = (cwd: string, ...args: string[]) => Promise<{ code: number | null; stdout: string; stderr: string }>;
export interface MergeItem { wt: string; branch: string }
export interface MergeResult {
  items: { branch: string; committedByClaude: boolean; uncommitted: boolean; wtHead: string; merged: boolean; code: number | null }[];
  conflict: boolean;
  conflictStatus: string;
  merged: Record<string, string>;
  finalList: string;
  cleanupFailed?: string[];
}

// D-10: plain git through runToEnd. baseHead is the project HEAD the worktrees were created from.
export async function mergeBack(git: Git, project: string, items: MergeItem[], files: string[] = []): Promise<MergeResult> {
  const baseHead = (await git(project, "rev-parse", "HEAD")).stdout.trim();
  const res: MergeResult = { items: [], conflict: false, conflictStatus: "", merged: {}, finalList: "" };
  for (const it of items) {
    const status = (await git(it.wt, "status", "--porcelain")).stdout.trim();
    const wtHead = (await git(it.wt, "rev-parse", "HEAD")).stdout.trim();
    await git(it.wt, "log", "--oneline", "-3");
    if (status) {
      // A failed add or commit would let the later merge report "Already up to date" as success.
      for (const args of [["add", "-A"], ["commit", "-m", `phase ${it.branch}`]]) {
        const r = await git(it.wt, ...args);
        if (r.code !== 0) throw new Error(`harness: git ${args[0]} failed in ${it.branch}: ${r.stderr.trim().slice(0, 200)}`);
      }
    }
    res.items.push({ branch: it.branch, committedByClaude: wtHead !== baseHead, uncommitted: !!status, wtHead, merged: false, code: null });
  }
  for (const [k, it] of items.entries()) {
    const m = await git(project, "merge", "--no-ff", "--no-edit", it.branch);
    res.items[k]!.code = m.code;
    res.items[k]!.merged = m.code === 0;
    if (m.code !== 0) {
      res.conflict = true;
      res.conflictStatus += (await git(project, "status", "--porcelain")).stdout;
      await git(project, "merge", "--abort");
    }
  }
  for (const f of files) res.merged[f] = (await git(project, "show", `HEAD:${f}`)).stdout;
  for (const it of items) {
    for (const args of [["worktree", "remove", "--force", "--", it.wt], ["branch", "-D", "--", it.branch]]) {
      const r = await git(project, ...args);
      if (r.code !== 0) (res.cleanupFailed ??= []).push(`${args[0]} ${it.branch}`);
    }
  }
  res.finalList = (await git(project, "worktree", "list", "--porcelain")).stdout;
  return res;
}

interface Launch { id: unknown; msg: unknown; tr: Rec; agentId?: string; path: string | null; branch: string | null; fail?: string; launched: boolean; start?: number; stop?: number }

function launches(a: { events: Rec[]; hookCalls: Rec[] }): Launch[] {
  const uses = a.events.filter((e) => e.type === "assistant" && e.parent_tool_use_id == null).flatMap((e) => blocks(e).filter((b) => b.type === "tool_use" && isAgent(b.name)).map((b) => ({ id: b.id, msg: obj(e.message).id })));
  return uses.map((u) => {
    const hook = (ev: string) => a.hookCalls.find((h) => h.event === ev && parse(h.stdin).tool_use_id === u.id);
    const post = hook("PostToolUse");
    const tr = obj(parse(post?.stdin).tool_response);
    const agentId = typeof tr.agentId === "string" ? tr.agentId : undefined;
    const failure = hook("PostToolUseFailure");
    const errored = a.events.find((e) => e.type === "user" && blocks(e).some((b) => b.type === "tool_result" && b.tool_use_id === u.id && b.is_error === true));
    const fail = failure ? String(parse(failure.stdin).error ?? "PostToolUseFailure") : errored ? JSON.stringify(blocks(errored)).slice(0, 300) : undefined;
    const ts = (ev: string) => {
      const h = a.hookCalls.find((x) => x.event === ev && agentId !== undefined && parse(x.stdin).agent_id === agentId);
      return h ? Date.parse(String(h.ts)) : undefined;
    };
    return {
      ...u,
      tr,
      agentId,
      path: typeof tr.worktreePath === "string" ? tr.worktreePath : null,
      branch: typeof tr.worktreeBranch === "string" ? tr.worktreeBranch : null,
      fail,
      launched: !!post && tr.status === "completed" && !fail,
      start: ts("SubagentStart"),
      stop: ts("SubagentStop"),
    };
  });
}

export interface Pair {
  events: Rec[];
  hookCalls: Rec[];
  worktrees: string; // porcelain list right after the session
  mainBefore: string;
  mainAfter: string;
  merge: MergeResult;
  nonces: Record<string, string>; // file -> nonce
  baseHead: string;
}

// Pure and non-throwing, so runOnce can pick the serial fallback with the same rule the judge uses.
export function parallelOf(a: { events: Rec[]; hookCalls: Rec[] }): { verdict: Verdict; sameMessage: boolean; intervals: [number, number][]; launchError?: string } {
  const ls = launches(a);
  const sameMessage = ls.length === 2 && ls[0]!.msg !== undefined && ls[0]!.msg === ls[1]!.msg;
  const intervals = ls.flatMap((l) => (l.start !== undefined && l.stop !== undefined ? [[l.start, l.stop] as [number, number]] : []));
  const overlap = intervals.length === 2 && intervals[0]![0] < intervals[1]![1] && intervals[1]![0] < intervals[0]![1];
  const launchError = ls.find((l) => l.fail)?.fail;
  return { verdict: v(sameMessage && ls.every((l) => l.launched) && overlap), sameMessage, intervals, launchError };
}

const worktreeCount = (list: string): number => list.split("\n").filter((l) => l.startsWith("worktree ")).length;
const landed = (m: MergeResult, nonces: Record<string, string>): boolean => Object.entries(nonces).every(([f, n]) => (m.merged[f] ?? "").includes(n));

export interface JudgeInput { pair1: Pair; pair2: Pair; noChange?: { worktrees: string; events: Rec[] }; serial?: Pair }

export function judge(i: JudgeInput): RunOutcome {
  const par = parallelOf(i.pair1);
  if (!par.sameMessage && !par.launchError) throw new Error("harness: model did not issue parallel calls");
  const l1 = launches(i.pair1);
  const l2 = launches(i.pair2);
  const all = [...l1, ...l2];
  const project = String(parse(i.pair1.hookCalls.find((h) => h.event === "PreToolUse")?.stdin).cwd ?? "");
  const paths = l1.map((l) => l.path);
  const mainClean = i.pair1.mainBefore === i.pair1.mainAfter && i.pair2.mainBefore === i.pair2.mainAfter;
  const isolated = mainClean && l1.length === 2 && l1.every((l) => l.launched && !!l.path && !!l.branch && l.path !== project) && new Set(paths).size === 2;
  const mergeOk = (p: Pair) => p.merge.items.length === 2 && p.merge.items.every((x) => x.merged) && !p.merge.conflict && landed(p.merge, p.nonces);
  const conflictDetected = i.pair2.merge.conflict && i.pair2.merge.conflictStatus.includes("UU shared.txt");
  const cleanup = worktreeCount(i.pair1.merge.finalList) === 1 && worktreeCount(i.pair2.merge.finalList) === 1 && !i.pair1.merge.cleanupFailed?.length && !i.pair2.merge.cleanupFailed?.length;
  const verdicts: Record<string, Verdict> = { parallel: par.verdict, isolated: v(isolated), mergeClean: v(mergeOk(i.pair1)), conflictDetected: v(conflictDetected), cleanup: v(cleanup) };
  let fallbackVerdicts: Record<string, Verdict> | undefined;
  if (i.serial) fallbackVerdicts = { serial: v(i.serial.merge.items.length === 2 && i.serial.merge.items.every((x) => x.merged) && landed(i.serial.merge, i.serial.nonces)) };
  const costByArm: Record<string, number> = { pair1: cost(i.pair1.events), pair2: cost(i.pair2.events) };
  if (i.noChange) costByArm.noChange = cost(i.noChange.events);
  if (i.serial) costByArm.serial = cost(i.serial.events);
  const notes: string[] = [];
  if (par.launchError) notes.push(`launch error: ${par.launchError}`);
  if (par.verdict === "no-go" && !i.serial) notes.push("parallel no-go but no serial fallback ran");
  return {
    verdict: ["parallel", "isolated", "mergeClean", "cleanup"].some((k) => verdicts[k] === "no-go") ? "no-go" : "go",
    notes,
    numbers: {
      verdicts,
      ...(fallbackVerdicts ? { fallbackVerdicts } : {}),
      worktreePaths: all.map((l) => l.path),
      branches: all.map((l) => l.branch),
      committedByClaude: [...i.pair1.merge.items, ...i.pair2.merge.items].map((x) => x.committedByClaude),
      keptAfterCall: [...l1.map((l) => !!l.path && i.pair1.worktrees.includes(l.path)), ...l2.map((l) => !!l.path && i.pair2.worktrees.includes(l.path))],
      mainUntouched: mainClean,
      noChangeRemoved: i.noChange ? worktreeCount(i.noChange.worktrees) === 1 : null,
      intervals: par.intervals,
      baseHead: i.pair1.baseHead,
      conflictStatus: i.pair2.merge.conflictStatus,
      ...(par.launchError ? { launchError: par.launchError } : {}),
      costUsd: Object.values(costByArm).reduce((s, x) => s + x, 0),
      costByArm,
    },
  };
}

const agentFile = (name: string): string => `---\nname: ${name}\ndescription: Loadout S15 phase agent\nmodel: haiku\n---\nDo exactly what the prompt says, nothing else.\n`;
const sub = (file: string, nonce: string) => `Run pwd with Bash, then use Read on ${file} in the current folder (relative path), then use Edit on ${file} to replace the text base with ${nonce}. Do not commit. Reply done.`;
const call = (name: string, file: string, nonce: string) => `an Agent call with subagent_type "${name}", description "s15 phase", isolation "worktree" and prompt "${sub(file, nonce)}"`;
const parallelPrompt = (name: string, f: [string, string], n: [string, string]) =>
  `In one single message, make both Agent calls at once (in parallel, two tool calls in the same reply): ${call(name, f[0], n[0])}, and ${call(name, f[1], n[1])}. Do not use any other tool. Then reply done.`;

export const s15: Spike = {
  id: "S15",
  fallback: "serial phases only: run the phases one after another (proof in numbers.fallbackVerdicts.serial)",
  async prepare() {
    return { probe: await hostProbe(), numbers: {} };
  },
  async runOnce({ sb, probe, token }: RunContext) {
    const paid = token !== "placeholder";
    const git: Git = (cwd, ...args) => runToEnd("git", args, { os: { ...realOs(), cwd }, env: sandboxEnv(sb, process.platform) });
    const need = async (...args: string[]) => {
      const r = await git(sb.project, ...args);
      if (r.code !== 0) throw new Error(`harness: git ${args[0]} failed: ${r.stderr}`);
      return r.stdout.trim();
    };
    await gitProject(sb);
    await appendFile(join(sb.project, ".git", "info", "exclude"), ".claude/\n"); // Pitfall 9: keep Claude's own folder out of the base commit and status
    const files = ["a.txt", "b.txt", "c.txt", "d.txt", "shared.txt"];
    for (const f of files) await writeFileAtomic(join(sb.project, f), "base\n");
    await need("add", ...files);
    await need("commit", "-m", "base");
    const baseHead = await need("rev-parse", "HEAD");
    const branch0 = await need("symbolic-ref", "--short", "HEAD");
    const worktrees = async (arm: string) => {
      const r = await git(sb.project, "worktree", "list", "--porcelain");
      await writeFileAtomic(join(sb.fixtures, `${arm}.worktrees.txt`), r.stdout);
      return r.stdout;
    };
    const status = async () => (await git(sb.project, "status", "--porcelain")).stdout;

    if (!paid) {
      // $0: two branches the spike makes itself, to prove merge-back and cleanup.
      const items: MergeItem[] = [];
      for (const [k, f] of (["a.txt", "b.txt"] as const).entries()) {
        const wt = join(sb.root, `wt${k}`);
        const br = `spike-wt${k}`;
        await need("worktree", "add", "-b", br, wt);
        await writeFileAtomic(join(wt, f), `edit${k}\n`);
        items.push({ wt, branch: br });
      }
      const m = await mergeBack(git, sb.project, items, ["a.txt", "b.txt"]);
      const ok = m.items.every((x) => x.merged) && !m.conflict && worktreeCount(m.finalList) === 1;
      await writeJsonAtomic(join(sb.fixtures, "placeholder.merge.json"), m);
      return { verdict: v(ok), notes: ["paid stage skipped (placeholder token)", `default branch ${branch0}`], numbers: { verdicts: { mergeClean: v(ok), cleanup: v(worktreeCount(m.finalList) === 1) }, baseHead } };
    }

    const agents = join(sb.project, ".claude", "agents");
    await mkdir(agents, { recursive: true });
    const name = "lo-s15-phase";
    await writeFileAtomic(join(agents, `${name}.md`), agentFile(name));
    const hook = (ev: string, matcher: string) => [cmdHook(probe, sb.fixtures, ev, { matcher })];
    await installProbe(sb, probe, {
      hooks: {
        PreToolUse: hook("PreToolUse", "^(Agent|Task|Bash)$"),
        PostToolUse: hook("PostToolUse", "^(Agent|Task|Read|Write|Edit|Bash)$"),
        PostToolUseFailure: hook("PostToolUseFailure", "^(Agent|Task|Read|Write|Edit|Bash)$"),
        SubagentStart: [cmdHook(probe, sb.fixtures, "SubagentStart")],
        SubagentStop: [cmdHook(probe, sb.fixtures, "SubagentStop")],
      },
    });
    const env = sandboxEnv(sb, process.platform, token, { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1" });
    // Read is added: Edit refuses a file the agent has not read (deviation from the plan's tool list).
    const tools = ["--allowedTools", "Agent", "Task", "Bash", "Read", "Write", "Edit"];
    const session = async (arm: string, turns: string[]) => {
      const s = await runSession({ env, cwd: sb.project, turns, args: tools, timeoutMs: 240000 });
      const { hookCalls } = await saveSession(sb, arm, s);
      if (s.timedOut) throw new Error(`harness: session timed out (${arm})`);
      const last = s.results[s.results.length - 1];
      if (!last) throw new Error(`harness: no result event (${arm})`);
      if (last.is_error === true) throw new Error(`harness: session is_error (${arm}, ${String(last.subtype)})`);
      return { events: s.events, hookCalls };
    };
    const nonce = () => crypto.randomUUID().slice(0, 8);
    const arm = async (label: string, f: [string, string], turns: (n: [string, string]) => string[]): Promise<Pair> => {
      const n: [string, string] = [nonce(), nonce()];
      const head = await need("rev-parse", "HEAD");
      const mainBefore = await status();
      const r = await session(label, turns(n));
      const mainAfter = await status();
      const wl = await worktrees(label);
      // T-05-13: only branches and paths parsed from tool_response, and only inside the sandbox project (path.relative, not a prefix match).
      const realProject = realpathSync(sb.project); // macOS tmp is a symlink; Claude reports the real path
      const inside = (p: string) => {
        const rel = relative(realProject, p);
        return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
      };
      const items = launches(r).flatMap((l) => (l.path && l.branch && inside(l.path) && /^\w[\w./-]*$/.test(l.branch) && l.branch !== branch0 ? [{ wt: l.path, branch: l.branch }] : []));
      const merge = await mergeBack(git, sb.project, items, f);
      await writeJsonAtomic(join(sb.fixtures, `${label}.merge.json`), merge);
      return { ...r, worktrees: wl, mainBefore, mainAfter, merge, nonces: { [f[0]]: n[0], [f[1]]: n[1] }, baseHead: head };
    };
    const pair1 = await arm("pair1", ["a.txt", "b.txt"], (n) => [parallelPrompt(name, ["a.txt", "b.txt"], n)]);
    const pair2 = await arm("pair2", ["shared.txt", "shared.txt"], (n) => [parallelPrompt(name, ["shared.txt", "shared.txt"], n)]);
    const nc = await session("noChange", [`Call the Agent tool once with subagent_type "${name}", description "s15 nochange", isolation "worktree" and prompt "Reply with exactly: ok". Then reply done.`]);
    const noChange = { events: nc.events, worktrees: await worktrees("noChange") };
    let serial: Pair | undefined;
    if (parallelOf(pair1).verdict === "no-go" && parallelOf(pair1).sameMessage) {
      serial = await arm("serial", ["c.txt", "d.txt"], (n) => [
        `Make one Agent call: ${call(name, "c.txt", n[0])}. Then reply done.`,
        `Make one Agent call: ${call(name, "d.txt", n[1])}. Then reply done.`,
      ]);
    }
    return judge({ pair1, pair2, noChange, serial });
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
