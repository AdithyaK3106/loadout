import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EMBEDDED } from "../../src/core/install/embedded.generated";
import { pidAlive } from "../../src/platform/proc";
import { Gateway } from "../../src/gateway/handlers";
import { realOs } from "../../src/platform/paths";

// ARCH §13 item 5. The assertion every time: no prompt is blocked by loadout errors, and state recovers.
const TOKEN = "t".repeat(32);
const TASK = "Add a pytest test for the slugify function in utils.py using tdd";
const TDD = "obra/superpowers/test-driven-development";
const dirs: string[] = [];
let errLog: ReturnType<typeof spyOn>;
beforeEach(() => { errLog = spyOn(console, "error").mockImplementation(() => {}); });
afterEach(() => {
  errLog.mockRestore();
  for (const d of dirs.splice(0)) {
    try { fs.chmodSync(path.join(d, "home", "state"), 0o755); } catch {}
    fs.rmSync(d, { recursive: true, force: true });
  }
});

// chmod cannot block root, and win32 has no POSIX modes: say so when the read-only test is skipped.
const R = (p: string) => path.resolve(import.meta.dir, "../..", p); // not cwd-relative
const NO_CHMOD = process.platform === "win32" || process.getuid?.() === 0;
if (NO_CHMOD) console.log("skipping read-only chaos test: running as root or on win32");

async function world(now?: () => number) {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "chaos-")));
  dirs.push(d);
  const home = path.join(d, "home");
  const claude = path.join(d, "claude");
  fs.cpSync(R("test/fixtures/library"), path.join(home, "library"), { recursive: true });
  fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ hook_token: TOKEN }));
  fs.writeFileSync(path.join(home, "config.yaml"), "routing:\n  default: auto\n"); // these tests exercise routing (DOGFOOD #57)
  // What `loadout install` writes: runs need the lo-phase-<kind> agent files.
  fs.mkdirSync(path.join(claude, "agents"), { recursive: true });
  for (const [k, v] of Object.entries(EMBEDDED)) if (k.startsWith("assets/agents/lo-phase-")) fs.writeFileSync(path.join(claude, "agents", path.basename(k)), v);
  const o = { ...realOs(), env: { ...process.env, LOADOUT_HOME: home, CLAUDE_CONFIG_DIR: claude }, cwd: d };
  const make = () => Gateway.create({ os: o, registryDir: R("registry/items"), lexiconFile: R("registry/lexicon.yaml"), now, semantic: async () => ({ ok: true, reason: "" }), hasBinary: () => true, hasSecret: async () => false });
  return { d, home, claude, make, gw: await make() };
}
type W = Awaited<ReturnType<typeof world>>;
const ctx = (o: any): string => o?.hookSpecificOutput?.additionalContext ?? "";
const prompt = (gw: Gateway, w: W, sid: string, p = TASK) => gw.hookPrompt({ hook_token: TOKEN, session_id: sid, prompt: p, cwd: w.d }) as Promise<any>;
const rqOf = (o: any) => /request_id=(rq_[0-9A-Z]{10})/.exec(ctx(o))![1]!;
const plan = (items: string[], extra: object = {}) => ({ tier: "small", phases: [{ key: "p1", kind: "task", goal: "g", size: "S", items, depends_on: [] }], risk: [], reasons: Object.fromEntries(items.map((i) => [i, "x"])), confidence: 0.9, ...extra });
const notBlocked = (o: any) => expect(o?.decision).toBeUndefined();
const SID = "sess-CHAOS001";
const sessionFile = (w: W, sid = SID) => path.join(w.home, "state", "sessions", `${sid}.json`);

describe("corrupt state never blocks a prompt", () => {
  test("session file, its backup, links.json and the lock file are garbage", async () => {
    const w = await world();
    await prompt(w.gw, w, SID); // creates state
    for (const f of [sessionFile(w), `${sessionFile(w)}.bak`, path.join(w.home, "state", "links.json"), path.join(w.home, "registry", "registry.lock.json")]) {
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, "\u0000{not json");
    }
    const out = await prompt(w.gw, w, SID);
    notBlocked(out);
    const post = await w.gw.hookPostTool({ hook_token: TOKEN, session_id: SID, tool_name: "Bash", tool_input: { command: "ls" }, tool_use_id: "a1" });
    notBlocked(post);
    notBlocked(await w.gw.hookPreTool({ hook_token: TOKEN, session_id: SID, tool_name: "Write", tool_input: { file_path: "x" }, tool_use_id: "a2" }));
  });

  test("a run.json that is garbage fails open and the next prompt routes", async () => {
    const w = await world();
    const rq = rqOf(await prompt(w.gw, w, SID));
    await w.gw.planSubmit({ request_id: rq, plan: { ...plan([]), tier: "medium", phases: [{ ...plan([]).phases[0], size: "M" }, { ...plan([]).phases[0], key: "p2", kind: "tests", depends_on: ["p1"] }] } });
    const s = JSON.parse(fs.readFileSync(sessionFile(w), "utf8"));
    fs.writeFileSync(path.join(w.d, ".loadout", "runs", s.run_id, "run.json"), "garbage");
    fs.writeFileSync(path.join(w.d, ".loadout", "runs", s.run_id, "run.json.bak"), "garbage");
    const out = await prompt(w.gw, w, SID, `${TASK} again`);
    notBlocked(out);
    expect(ctx(out)).toContain("New task"); // the broken run no longer owns the conversation
    expect(((await w.gw.nextRun({ run_id: s.run_id })) as any).error.code).toBe("LO-201");
  });
});

describe("a broken scout never blocks the work", () => {
  test("invalid JSON twice: the fallback plan is applied", async () => {
    const w = await world();
    const rq = rqOf(await prompt(w.gw, w, SID));
    expect(((await w.gw.planSubmit({ request_id: rq, plan: "{{{ not a plan" })) as any).error.code).toBe("LO-101");
    const second: any = await w.gw.planSubmit({ request_id: rq, plan: { garbage: true } });
    expect(second.warnings.join()).toContain("keyword fallback");
    expect(second.applied.skills.map((k: any) => k.id)).toContain(TDD);
  });

  test("the scout ends without submitting: fallback at PostToolUse", async () => {
    const w = await world();
    await prompt(w.gw, w, SID);
    const out: any = await w.gw.hookPostTool({ hook_token: TOKEN, session_id: SID, tool_name: "Agent", tool_use_id: "s1", tool_input: { subagent_type: "loadout-scout", prompt: "request_id=x" }, tool_response: { status: "completed", content: [{ type: "text", text: "I could not do it" }] } });
    expect(ctx(out)).toContain("keyword fallback");
  });

  test("the scout never runs and the model edits anyway: blocked once, then allowed", async () => {
    const w = await world();
    await prompt(w.gw, w, SID);
    const edit = () => w.gw.hookPreTool({ hook_token: TOKEN, session_id: SID, tool_name: "Write", tool_input: { file_path: "x.py" }, tool_use_id: "e" + Math.random() }) as Promise<any>;
    expect((await edit()).hookSpecificOutput.permissionDecision).toBe("deny");
    expect(await edit()).toEqual({});
  });
});

describe("the disk and the filesystem misbehave", () => {
  test.skipIf(NO_CHMOD)("state folder is read-only: every hook still answers", async () => {
    const w = await world();
    await prompt(w.gw, w, SID);
    fs.chmodSync(path.join(w.home, "state"), 0o555);
    fs.chmodSync(path.join(w.home, "state", "sessions"), 0o555);
    notBlocked(await prompt(w.gw, w, "sess-CHAOS002"));
    notBlocked(await w.gw.hookPostTool({ hook_token: TOKEN, session_id: SID, tool_name: "Bash", tool_input: {}, tool_use_id: "b1" }));
    const s: any = await w.gw.status();
    expect(s.error).toBeUndefined();
    fs.chmodSync(path.join(w.home, "state", "sessions"), 0o755);
  });

  test("a linked skill folder deleted while in use is linked again by the next plan", async () => {
    const w = await world();
    const rq = rqOf(await prompt(w.gw, w, SID));
    await w.gw.planSubmit({ request_id: rq, plan: plan([TDD]) });
    const link = path.join(w.claude, "skills", "lo-obra-superpowers-test-driven-development");
    fs.rmSync(link, { recursive: true, force: true });
    const rq2 = rqOf(await prompt(w.gw, w, SID, `${TASK} +route`));
    const r: any = await w.gw.planSubmit({ request_id: rq2, plan: plan([TDD]) });
    expect(r.applied.skills).toHaveLength(1);
    expect(fs.existsSync(path.join(link, "SKILL.md"))).toBe(true);
  });

  test("the library folder is gone: the item is skipped, the prompt is not blocked", async () => {
    const w = await world();
    fs.rmSync(path.join(w.home, "library"), { recursive: true, force: true });
    const rq = rqOf(await prompt(w.gw, w, SID));
    const r: any = await w.gw.planSubmit({ request_id: rq, plan: plan([TDD]) });
    expect(r.applied.skills).toEqual([]);
    expect(r.error).toBeUndefined();
  });
});

describe("another process holds the lock", () => {
  test("links.json lock held by a live process: the plan applies without links and nothing throws", async () => {
    const w = await world();
    fs.mkdirSync(path.join(w.home, "state"), { recursive: true });
    const holder = Bun.spawn(["bun", "-e", `import { withLock } from ${JSON.stringify(path.resolve("src/platform/locks.ts"))}; await withLock(${JSON.stringify(path.join(w.home, "state", "links.json"))}, "links", async () => { console.log("held"); await Bun.sleep(8000); });`], { stdout: "pipe", stderr: "ignore" });
    try {
      const reader = holder.stdout.getReader();
      await reader.read(); // "held"
      const rq = rqOf(await prompt(w.gw, w, SID));
      const t0 = Date.now();
      const r: any = await w.gw.planSubmit({ request_id: rq, plan: plan([TDD]) });
      expect(r.error).toBeUndefined();
      expect(r.applied.skills).toEqual([]); // could not link, failed open
      expect(Date.now() - t0).toBeLessThan(6000);
    } finally {
      holder.kill();
    }
  }, 20_000);
});

describe("many sessions at once", () => {
  test("10 sessions, 10 gateways, one home and one project: all plans apply, refcounts balance, release leaves nothing", async () => {
    const w = await world();
    const gws = await Promise.all(Array.from({ length: 10 }, () => w.make()));
    const sids = gws.map((_, i) => `sess-CHAOS1${String(i).padStart(2, "0")}`);
    const plans = await Promise.all(gws.map(async (gw, i) => {
      const rq = rqOf(await prompt(gw, w, sids[i]!));
      return (await gw.planSubmit({ request_id: rq, plan: plan([TDD, "engineering/testing-strategy"]) })) as any;
    }));
    for (const p of plans) {
      expect(p.error).toBeUndefined();
      expect(p.applied.skills.length).toBe(2);
    }
    const links = JSON.parse(fs.readFileSync(path.join(w.home, "state", "links.json"), "utf8")).links;
    expect(links["lo-obra-superpowers-test-driven-development"].refs).toHaveLength(10);
    expect(fs.readdirSync(path.join(w.claude, "skills")).filter((n) => n.startsWith("lo-"))).toHaveLength(2);
    for (const gw of gws) await gw.release();
    expect(fs.readdirSync(path.join(w.claude, "skills")).filter((n) => n.startsWith("lo-"))).toEqual([]);
  }, 30_000);
});

describe("the gateway is killed and state recovers", () => {
  test("links of a dead gateway are cleaned by the next one; a run carries on in the new process", async () => {
    let now = 1_000_000;
    const w = await world(() => now);
    const rq = rqOf(await prompt(w.gw, w, SID));
    const two = { ...plan([TDD]), tier: "medium", phases: [{ ...plan([TDD]).phases[0], kind: "code", size: "M" }, { ...plan([]).phases[0], key: "p2", kind: "tests", depends_on: ["p1"] }] };
    await w.gw.planSubmit({ request_id: rq, plan: two });
    const run = JSON.parse(fs.readFileSync(sessionFile(w), "utf8")).run_id;
    // "kill -9": no release, and the recorded owner pid is made to look dead.
    const lf = path.join(w.home, "state", "links.json");
    const links = JSON.parse(fs.readFileSync(lf, "utf8"));
    for (const e of Object.values<any>(links.links)) for (const r of e.refs) r.pid = 2_000_000_000;
    fs.writeFileSync(lf, JSON.stringify(links));
    expect(pidAlive(2_000_000_000)).toBe(false);
    const gw2 = await w.make(); // starts, runs the link gc
    expect(fs.readdirSync(path.join(w.claude, "skills")).filter((n) => n.startsWith("lo-"))).toEqual([]);
    // The resumed session binds to the same session id and the run is still there.
    now += 20_000;
    await gw2.hookPrompt({ hook_token: TOKEN, session_id: SID, prompt: "continue please with the next bit", cwd: w.d });
    const n: any = await gw2.nextRun({ run_id: run });
    expect(n.launch[0].phase).toBe("p1");
    expect(n.launch[0].agent.subagent_type).toBe("lo-phase-code");
  });
});

describe("a missing secret or tool", () => {
  test("an item that needs one is dropped with a hint and the prompt still routes", async () => {
    const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "chaos-")));
    dirs.push(d);
    const home = path.join(d, "home");
    const reg = path.join(d, "reg");
    fs.cpSync(R("registry/items"), reg, { recursive: true });
    fs.writeFileSync(path.join(reg, "needs.yaml"), "id: acme/needs\ntype: skill\nname: n\nsummary: s\naliases: [needs]\ntags: []\nstacks: [any]\nphases: [task]\ntriggers: []\ntrust: vetted\ntier: dormant\nactivation: {}\nrequires: { secrets: [ACME_API_KEY] }\n");
    fs.cpSync(R("test/fixtures/library"), path.join(home, "library"), { recursive: true });
    fs.mkdirSync(path.join(home, "library", "acme__needs"), { recursive: true });
    fs.writeFileSync(path.join(home, "library", "acme__needs", "SKILL.md"), "---\nname: n\ndescription: d\n---\nx\n");
    fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ hook_token: TOKEN }));
    fs.writeFileSync(path.join(home, "config.yaml"), "routing:\n  default: auto\n"); // these tests exercise routing (DOGFOOD #57)
    const gw = await Gateway.create({ os: { ...realOs(), env: { ...process.env, LOADOUT_HOME: home, CLAUDE_CONFIG_DIR: path.join(d, "claude") }, cwd: d }, registryDir: reg, lexiconFile: R("registry/lexicon.yaml"), semantic: async () => ({ ok: true, reason: "" }), hasSecret: async () => false });
    const rq = rqOf(await gw.hookPrompt({ hook_token: TOKEN, session_id: SID, prompt: TASK, cwd: d }));
    const r: any = await gw.planSubmit({ request_id: rq, plan: plan(["acme/needs", TDD]) });
    expect(r.applied.skills.map((k: any) => k.id)).toEqual([TDD]);
    expect(r.warnings.join()).toContain("ACME_API_KEY");
  });
});

describe("hooks with bad input", () => {
  test("wrong token, missing and hostile session ids, junk fields", async () => {
    const w = await world();
    expect(await w.gw.hookPrompt({ hook_token: "wrong", session_id: SID, prompt: TASK })).toEqual({});
    expect(await w.gw.hookPrompt({ hook_token: TOKEN, prompt: TASK })).toEqual({});
    expect(await w.gw.hookPrompt({ hook_token: TOKEN, session_id: "../../etc/passwd", prompt: TASK })).toEqual({});
    notBlocked(await w.gw.hookPrompt({ hook_token: TOKEN, session_id: SID, prompt: 42, cwd: {} }));
    notBlocked(await w.gw.hookPreTool({ hook_token: TOKEN, session_id: SID, tool_name: null, tool_input: 5 }));
    notBlocked(await w.gw.hookPostTool({ hook_token: TOKEN, session_id: SID, tool_name: {}, tool_input: "{{", tool_response: [] }));
    notBlocked(await w.gw.hookStop({ hook_token: TOKEN, session_id: SID, stop_hook_active: {} }));
    notBlocked(await w.gw.hookSubagentStop({ hook_token: TOKEN, session_id: SID, agent_type: 7 }));
  });
});
