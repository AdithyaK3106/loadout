// SIMPLIFY §13, layer one: a scripted host drives the gateway, the hooks and `loadout ai` through the eight scenarios, in
// normal and bypass permission mode. No model runs. Uninstall scenarios (keep data, purge with own add-ons, no-terminal
// refusal) are in test/unit/install/uninstall-cmd.test.ts, "an edited file is kept" in test/unit/install/install.test.ts.
import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { sessionStartOut } from "../../src/core/hooks/session";
import { install } from "../../src/core/install/install";
import { EMBEDDED } from "../../src/core/install/embedded.generated";
import { startLine } from "../../src/core/start-check";
import { Gateway } from "../../src/gateway/handlers";
import { ai, clean, sandbox } from "../helpers/ai";
import { fakeClaude } from "../helpers/fake-claude";

afterEach(clean);

const TDD = "obra/superpowers/test-driven-development";
const SID = "sess-SCEN0001";
const TASK = "Add a pytest test for the slugify function in utils.py";
const CHAT = "what is a monad, in a sentence or two please";
const small = { tier: "small", phases: [{ key: "p1", kind: "task", goal: "write the test", size: "S", items: [TDD], depends_on: [] }], risk: [], reasons: { [TDD]: "fits" }, confidence: 0.9 };
const big = { tier: "big", risk: [], reasons: {}, confidence: 0.9, phases: ["architecture", "code", "tests"].map((k, i) => ({ key: `p${i + 1}`, kind: k, goal: `goal ${k}`, size: "M", items: [], depends_on: i ? [`p${i}`] : [] })) };
const ctx = (o: any): string => o?.hookSpecificOutput?.additionalContext ?? "";

// A fresh install followed by what the AI-guided setup runs.
async function host(mode: string, library = true) {
  const s = sandbox();
  const claudeCli = fakeClaude();
  const o = { ...s.os, homedir: s.d, env: { ...s.os.env, CLAUDECODE: undefined, AI_AGENT: undefined, CLAUDE_CODE_ENTRYPOINT: undefined, CLAUDE_CODE_SESSION_ATTENDED: undefined, LOADOUT_HEADLESS: undefined, LOADOUT_DEV: undefined } };
  await install({ os: o, run: claudeCli.run });
  if (library) {
    fs.cpSync("test/fixtures/library", path.join(s.home, "library"), { recursive: true });
    fs.rmSync(path.join(s.home, "registry", "registry.lock.json"), { force: true }); // unpinned test content: no lock to check it against
  }
  for (const [k, v] of Object.entries(EMBEDDED)) if (k.startsWith("assets/agents/lo-phase-")) fs.writeFileSync(path.join(s.claude, "agents", path.basename(k)), v);
  const loadout = (args: string[]) => ai(args, o, { run: claudeCli.run });
  const setup = async () => {
    for (const [k, v] of [["scout_model", "haiku"], ["big_jobs", "ask"], ["spend_cap", "10"], ["stack", "python"]]) expect((await loadout(["set", k!, v!, "--group", "setup-1"])).ok).toBe(true);
  };
  let next = small as object;
  let scouts = 0;
  let gw: Gateway | undefined;
  const gateway = async () => (gw ??= await Gateway.create({ os: o, registryDir: "registry/items", lexiconFile: "registry/lexicon.yaml", semantic: async () => ({ ok: true, reason: "" }), scout: async () => (scouts++, { value: next, costUsd: 0.003 }) as never }));
  const token = () => JSON.parse(fs.readFileSync(path.join(s.home, "config.json"), "utf8")).hook_token as string;
  const base = () => ({ hook_token: token(), session_id: SID, cwd: s.d, permission_mode: mode });
  const prompt = async (p: string) => (await gateway()).hookPrompt({ ...base(), prompt: p });
  const session = () => JSON.parse(fs.readFileSync(path.join(s.home, "state", "sessions", `${SID}.json`), "utf8"));
  return { ...s, os: o, run: claudeCli.run, loadout, setup, gateway, base, prompt, session, scouts: () => scouts, plan: (p: object) => void (next = p) };
}
type Host = Awaited<ReturnType<typeof host>>;

async function startBig(h: Host) {
  h.plan(big);
  await h.prompt("build the CSV export feature across the app with tests");
  const gw = await h.gateway();
  await gw.route();
  const run = h.session().run_id as string;
  expect(run).toBeTruthy();
  fs.writeFileSync(path.join(h.d, ".loadout", "runs", run, "plan.md"), "## Decisions\na\n## Components\nb\n## Interfaces\nc\n## Risks\nd\n## Open questions\ne\n");
  const card: any = await gw.checkpoint({ run_id: run });
  return { gw, run, card };
}

async function finishRun(h: Host, gw: Gateway, run: string) {
  for (let i = 0; i < 6; i++) {
    const n: any = await gw.nextRun({ run_id: run });
    if (n.status === "completed") return;
    const file = JSON.parse(fs.readFileSync(path.join(h.d, ".loadout", "runs", run, "run.json"), "utf8"));
    const p = file.phases.find((x: any) => x.status === "running");
    const out = path.resolve(h.d, p.handoff.path);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, p.handoff.required_sections.map((x: string) => `${x}\nall 3 tests pass\n`).join(""));
    const r: any = await gw.phaseResult({ run_id: run, phase: p.key, status: "success", handoff_path: p.handoff.path, summary: "done" });
    expect(r.gate).toBe("passed");
  }
}

describe.each(["default", "bypassPermissions"])("scenarios in %s mode", (mode) => {
  test("1: fresh install, setup, then the first coding prompt is routed", async () => {
    const h = await host(mode);
    await h.setup();
    expect(ctx(await h.prompt(TASK))).toContain("loadout_route");
    const text = await (await h.gateway()).route();
    expect(text).toContain("test-driven-development");
    expect(h.session().active.skills).toEqual([TDD]);
  });

  test("2: a chat prompt is not routed and blocks nothing", async () => {
    const h = await host(mode);
    await h.setup();
    await h.prompt(CHAT); // the host's model never calls loadout_route for it
    expect(h.scouts()).toBe(0);
    expect(h.session().needs_scout).toBe(false);
    expect(await (await h.gateway()).hookPreTool({ ...h.base(), tool_name: "Edit", tool_use_id: "t1", tool_input: { file_path: "a.py" } })).toEqual({});
  });

  test("3: a big job shows its plan card with the cost, and runs to completion", async () => {
    const h = await host(mode);
    await h.setup();
    const x = await startBig(h);
    expect(x.card.card_markdown).toContain("Estimated cost: about $");
    expect(x.card.status).toBe("awaiting_checkpoint"); // bypass mode still asks: only big_jobs=always skips the question
    expect(((await x.gw.runDecide({ run_id: x.run, decision: "approve" })) as any).status).toBe("running");
    await finishRun(h, x.gw, x.run);
    expect(((await x.gw.nextRun({ run_id: x.run })) as any).status).toBe("completed");
  });

  test("4: at the spend cap routing pauses, and a big job already started finishes", async () => {
    const h = await host(mode);
    await h.setup();
    const x = await startBig(h);
    await x.gw.runDecide({ run_id: x.run, decision: "approve" });
    // Lowered under what the scout already cost: the cap is hit from here on.
    expect((await h.loadout(["set", "spend_cap", "0.001"])).ok).toBe(true);
    const scoutsBefore = h.scouts();
    await finishRun(h, x.gw, x.run);
    expect(((await x.gw.nextRun({ run_id: x.run })) as any).status).toBe("completed");
    expect(ctx(await h.prompt(TASK))).toContain("paused");
    await x.gw.route();
    expect(h.scouts()).toBe(scoutsBefore);
  });

  test("5: a broken hook is found at start, a repair is offered, and a no silences it for 7 days", async () => {
    const h = await host(mode, false);
    await h.setup();
    expect(await startLine(h.os)).toBeUndefined();
    const settings = path.join(h.claude, "settings.json");
    const cur = JSON.parse(fs.readFileSync(settings, "utf8"));
    delete cur.hooks.UserPromptSubmit;
    fs.writeFileSync(settings, JSON.stringify(cur));
    const line = (await startLine(h.os))!;
    expect(line).toContain("Broken");
    expect(await sessionStartOut(JSON.stringify({ source: "startup", session_id: SID, permission_mode: mode }), h.os)).toContain("Broken");
    const step = (await h.loadout(["fix"])).data.plan.steps[0].id as string;
    expect((await h.loadout(["fix", "--snooze", step])).data.changed).toBe(true);
    expect(await startLine(h.os)).toBeUndefined();
    const until = JSON.parse(fs.readFileSync(path.join(h.home, "state", "snooze.json"), "utf8"))[step] as number;
    expect(Math.round((until - Date.now()) / 86_400_000)).toBe(7);
  });

  test("6: add then undo restores the exact prior state", async () => {
    const h = await host(mode);
    await h.setup();
    const skill = path.join(h.claude, "skills", "notes");
    fs.mkdirSync(skill, { recursive: true });
    fs.writeFileSync(path.join(skill, "SKILL.md"), "---\nname: notes\ndescription: my notes\n---\nbody\n");
    const key = (await h.loadout(["catalog"])).data.rows.find((r: any) => r.name === "notes").key;
    const snapshot = () => [path.join(h.claude, "settings.json"), path.join(skill, "SKILL.md")].map((f) => fs.readFileSync(f, "utf8"));
    const before = snapshot();
    expect((await h.loadout(["add", "--on", key, "--yes"])).ok).toBe(true);
    expect(snapshot()).not.toEqual(before);
    expect((await h.loadout(["undo"])).ok).toBe(true);
    expect(snapshot()).toEqual(before);
  });

  test("7: running setup again changes nothing and duplicates nothing", async () => {
    const h = await host(mode);
    await h.setup();
    const config = () => fs.readFileSync(path.join(h.home, "config.yaml"), "utf8");
    const history = async () => (await h.loadout(["undo", "--list"])).data;
    const [c, hist] = [config(), JSON.stringify(await history())];
    await h.setup();
    expect(config()).toBe(c);
    expect(JSON.stringify(await history())).toBe(hist);
  });

  // 8 is this describe.each: every flow above runs in both modes.
});

test("phase workers inherit the session's permission mode: no loadout agent file sets one", () => {
  const agents = Object.entries(EMBEDDED).filter(([k]) => k.startsWith("assets/agents/"));
  expect(agents.length).toBe(10);
  for (const [name, text] of agents) expect(text, name).not.toMatch(/^permissionMode:/m);
});
