import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { writeFileAtomic } from "../../src/platform/fsx";
import { linkSkill, linksDeps } from "../../src/platform/links";
import { realOs } from "../../src/platform/paths";
import { saveSession } from "./harness/fixtures";
import { aggregate, aggregateByKey, type Verdict } from "./harness/ledger";
import { cmdHook, installProbe, sandboxEnv, type Sandbox } from "./harness/sandbox";
import { runSession, sessionCost } from "./harness/session";
import { hostProbe, type RunOutcome, type RunContext, type Spike } from "./harness/spike";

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

const SWEEP = [0, 1, 2, 5, 10]; // seconds, D-05
const PROBE = "/list-agents"; // local turn, $0
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const ask = (name: string): string => `Call the Skill tool with skill "${name}" now. Do not call any other tool. Then reply done.`;

export interface Free { name: string; events: Rec[]; arrivals: number[]; stamp: number }
export interface Paid { name: string; events: Rec[]; hookCalls: Rec[]; mutatedAt: number }
export interface JudgeInput {
  absent: Free;
  fine: Free;
  d: (Paid & { targetS: number })[];
  copy?: Free & { missing: string; events: Rec[]; hookCalls: Rec[]; method: string };
  newSession: { name: string; events: Rec[] };
  idle?: Free;
}

const inits = (events: Rec[]): number[] => events.flatMap((e, k) => (e.type === "system" && e.subtype === "init" ? [k] : []));
const lists = (e: Rec | undefined, name: string): boolean => Array.isArray(e?.skills) && (e!.skills as unknown[]).some((s) => s === name || String(s).endsWith(":" + name));
const listed = (events: Rec[], name: string): boolean => inits(events).some((k) => lists(events[k], name));

// First per-turn init that lists the name, minus the stamp (same performance.now clock as arrivals).
function delay(f: Free): { initMs: number | null; changedMs: number | null } {
  const k = inits(f.events).find((j) => lists(f.events[j], f.name));
  const c = f.events.findIndex((e) => e.type === "system" && e.subtype === "commands_changed");
  return { initMs: k === undefined ? null : Math.round(f.arrivals[k]! - f.stamp), changedMs: c < 0 ? null : Math.round(f.arrivals[c]! - f.stamp) };
}

// D-06: picked only from hook records and tool results, never from model text.
function pick(events: Rec[], hookCalls: Rec[], name: string, mutatedAt: number, arm: string): { called: boolean; picked: boolean; actualMs: number | null; note?: string } {
  const called = events.some((e) => e.type === "assistant" && blocks(e).some((b) => b.type === "tool_use" && b.name === "Skill" && obj(b.input).skill === name));
  if (!called) {
    if (listed(events, name)) throw new Error(`harness: model did not call Skill (${arm})`);
    return { called, picked: false, actualMs: null, note: `${arm}: not listed, no call` };
  }
  const rec = (ev: string) => hookCalls.find((h) => h.event === ev && parse(h.stdin).tool_name === "Skill" && obj(parse(h.stdin).tool_input).skill === name);
  const pre = rec("PreToolUse");
  const post = rec("PostToolUse");
  const id = parse(post?.stdin).tool_use_id;
  const errored = events.some((e) => e.type === "user" && blocks(e).some((b) => b.type === "tool_result" && b.tool_use_id === id && b.is_error === true));
  return { called, picked: !!post && !rec("PostToolUseFailure") && !errored, actualMs: pre ? Date.parse(String(pre.ts)) - mutatedAt : null };
}

export function judge(i: JudgeInput): RunOutcome {
  const notes: string[] = [];
  const verdicts: Record<string, Verdict> = {};
  const delays = i.d.map((a) => {
    const p = pick(a.events, a.hookCalls, a.name, a.mutatedAt, `d${a.targetS}`);
    if (p.note) notes.push(p.note);
    return { targetS: a.targetS, actualMs: p.actualMs, picked: p.picked };
  });
  const hit = delays.filter((d) => d.picked && d.actualMs !== null).map((d) => d.actualMs!);
  if (i.d.length) verdicts.link = delays.some((d) => d.picked) ? "go" : "no-go";
  let copy: { picked: boolean; initMs: number | null; method: string } | undefined;
  if (i.copy) {
    if (i.copy.method !== "copy") throw new Error("harness: copy fallback not taken");
    const miss = pick(i.copy.events, i.copy.hookCalls, i.copy.missing, 0, "copy-missing");
    if (miss.picked) throw new Error("harness: unknown skill reported as picked");
    const p = pick(i.copy.events, i.copy.hookCalls, i.copy.name, 0, "copy");
    if (p.note) notes.push(p.note);
    copy = { picked: p.picked, initMs: delay(i.copy).initMs, method: i.copy.method };
    verdicts.copy = p.picked ? "go" : "no-go";
  } else notes.push("paid stage skipped (placeholder token)");
  const idle = i.idle ? delay(i.idle).initMs : undefined;
  if (idle !== undefined) notes.push(`idle 65 s then link: picked up after ${idle} ms`);
  const fine = delay(i.fine);
  const all = [i.absent, i.fine, i.copy, i.idle, ...i.d].filter((x) => x).map((x) => x!.events).concat([i.newSession.events]);
  const costUsd = all.reduce((s, ev) => s + sessionCost(ev), 0);
  return {
    verdict: Object.values(verdicts).includes("no-go") ? "no-go" : "go",
    notes,
    numbers: {
      verdicts,
      delays,
      firstPickupMs: hit.length ? Math.min(...hit) : null,
      fineDelayMs: fine.initMs,
      commandsChangedMs: fine.changedMs,
      newSessionSees: listed(i.newSession.events, i.newSession.name),
      absentFolderPickedUp: listed(i.absent.events, i.absent.name),
      idleDelayMs: idle ?? null,
      copy: copy ?? null,
      costUsd,
    },
  };
}

async function writeSkill(sb: Sandbox, name: string): Promise<string> {
  const dir = join(sb.root, "loadout", "library", name);
  await mkdir(dir, { recursive: true });
  await writeFileAtomic(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: Loadout S2 probe skill. Use only when asked for ${name}.\n---\nReply with exactly: ok\n`);
  return dir;
}

export const s2: Spike = {
  id: "S2",
  fallback: "copy plus marker via links.ts, then Read SKILL.md (ARCH §14 S2); proof in numbers.perRun[*].copy",
  async prepare() {
    return { probe: await hostProbe(), numbers: {} };
  },
  async runOnce({ sb, probe, token, run }: RunContext) {
    const paid = token !== "placeholder";
    const nonce = crypto.randomUUID().slice(0, 8);
    const name = (arm: string) => `lo-s2-${nonce}-${arm}`;
    const arms = ["absent", "fine", ...SWEEP.map((s) => `d${s}`), "copy", "missing", "idle"];
    const dirs: Record<string, string> = {};
    for (const a of arms) if (a !== "missing") dirs[a] = await writeSkill(sb, name(a));
    const os = { ...realOs(), env: { ...realOs().env, LOADOUT_HOME: join(sb.root, "loadout") } };
    const skills = join(sb.cfg, "skills");
    const hook = (ev: string) => [cmdHook(probe, sb.fixtures, ev, { matcher: "^Skill$" })];
    await installProbe(sb, probe, { hooks: { PreToolUse: hook("PreToolUse"), PostToolUse: hook("PostToolUse"), PostToolUseFailure: hook("PostToolUseFailure") } });
    const env = sandboxEnv(sb, process.platform, token);
    const link = (a: string, deps = linksDeps) => linkSkill(name(a), dirs[a]!, skills, os, deps);
    const session = async (arm: string, turns: string[], beforeTurn?: (i: number) => Promise<void> | void, args?: string[]) => {
      const s = await runSession({ env, cwd: sb.project, turns, beforeTurn, args, timeoutMs: 180000 });
      const { hookCalls } = await saveSession(sb, arm, s);
      if (s.timedOut) throw new Error(`harness: session timed out (${arm})`);
      const last = s.results[s.results.length - 1];
      if (!last) throw new Error(`harness: no result event (${arm})`);
      if (last.is_error === true) throw new Error(`harness: session is_error (${arm}, ${String(last.subtype)})`);
      return { events: s.events, arrivals: s.arrivals, hookCalls };
    };
    const probes = (n: number) => Array(n).fill(PROBE) as string[];
    // Free arms: a probe turn, a link before turn 1, then probes every 500 ms until the init lists the skill.
    const free = async (arm: string, n: number, pre = 0): Promise<Free> => {
      let stamp = 0;
      const r = await session(arm, probes(n + 1), async (i) => {
        if (i === 1) {
          if (pre) await sleep(pre);
          await link(arm);
          stamp = performance.now();
        } else if (i > 1) await sleep(arm === "idle" ? 1000 : 500);
      });
      return { name: name(arm), events: r.events, arrivals: r.arrivals, stamp };
    };
    // Absent must run first: the skills folder must not exist yet.
    const absent = await free("absent", 30);
    await mkdir(skills, { recursive: true });
    const fine = await free("fine", 30);
    const d: JudgeInput["d"] = [];
    const copy = {} as Partial<NonNullable<JudgeInput["copy"]>>;
    if (paid) {
      for (const s of SWEEP) {
        let mutatedAt = 0;
        const r = await session(`d${s}`, [PROBE, ask(name(`d${s}`))], async (i) => {
          if (i !== 1) return;
          await link(`d${s}`);
          mutatedAt = Date.now();
          await sleep(s * 1000);
        }, ["--allowedTools", "Skill"]);
        d.push({ targetS: s, name: name(`d${s}`), events: r.events, hookCalls: r.hookCalls, mutatedAt });
      }
      const miss = `lo-s2-${nonce}-missing`;
      let stamp = 0;
      let method = "";
      const turns = [PROBE, ask(miss), ...probes(20), ask(name("copy"))];
      const r = await session("copy", turns, async (i) => {
        if (i === 2) {
          const failing = Object.assign(new Error("EPERM"), { code: "EPERM" });
          method = (await link("copy", { ...linksDeps, symlink: (async () => { throw failing; }) as typeof linksDeps.symlink })).method;
          stamp = performance.now();
        } else if (i > 2) await sleep(500);
      }, ["--allowedTools", "Skill"]);
      Object.assign(copy, { name: name("copy"), missing: miss, events: r.events, arrivals: r.arrivals, hookCalls: r.hookCalls, stamp, method });
    }
    const nsName = paid ? name("d10") : name("fine");
    const ns = await session("newSession", [PROBE]);
    const idle = run === 1 ? await free("idle", 40, 65000) : undefined;
    return judge({ absent, fine, d, copy: paid ? (copy as NonNullable<JudgeInput["copy"]>) : undefined, newSession: { name: nsName, events: ns.events }, idle });
  },
  summarize(outcomes) {
    const n = (o: RunOutcome) => o.numbers as { verdicts: Record<string, Verdict> };
    return { numbers: { verdicts: aggregateByKey(outcomes.map((o) => n(o).verdicts)), overall: aggregate(outcomes.map((o) => o.verdict)) } };
  },
};
