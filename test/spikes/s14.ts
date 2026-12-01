import { join } from "node:path";
import { writeFileAtomic } from "../../src/platform/fsx";
import { readJsonl, saveSession } from "./harness/fixtures";
import { cmdHook, hookOut, installProbe, sandboxEnv, seedOnboarding } from "./harness/sandbox";
import { runSession } from "./harness/session";
import { hostProbe, type RunOutcome, type Spike } from "./harness/spike";
import { startTui, waitReady } from "./harness/tmux";
import { REDACTED, SECRET_NAME } from "./probe/hook";

type Rec = Record<string, unknown>;
type Side = { hookCalls: Rec[]; mcpCalls: Rec[] };

const ALLOW = "CLAUDE,TERM,CI,LOADOUT";
const BLOCK = { decision: "block", reason: "loadout spike" };
const NOT_WIN32 = "not run on win32";

const obj = (v: unknown): Rec => (v && typeof v === "object" ? (v as Rec) : {});
const str = (v: unknown) => (typeof v === "string" ? v : undefined);

function leakCheck(side: Side) {
  for (const r of [...side.hookCalls, ...side.mcpCalls]) {
    for (const [k, v] of Object.entries(obj(r.env))) if (SECRET_NAME.test(k) && v !== REDACTED) throw new Error(`harness: env dump leaked ${k}`);
    // Values too: a token under a harmless name or inside a longer value passes the name check.
    if (/sk-ant-/.test(JSON.stringify(r.env ?? {}))) throw new Error("harness: env dump leaked a token value");
  }
}

function ups(side: Side, label: string) {
  const h = side.hookCalls.find((c) => c.event === "UserPromptSubmit");
  if (!h) throw new Error(`harness: ${label} side has no UserPromptSubmit hook record`);
  let keys: string[] = [];
  try {
    keys = Object.keys(obj(JSON.parse(String(h.stdin ?? "{}"))));
  } catch {} // unparsable stdin is a finding: no keys
  return { env: obj(h.env), keys, mcpEnv: obj(side.mcpCalls.find((m) => m.method === "env")?.env) };
}

export function judge(i: { p: Side; tui: Side | typeof NOT_WIN32; platform: NodeJS.Platform }): RunOutcome {
  leakCheck(i.p);
  if (i.tui !== NOT_WIN32) leakCheck(i.tui);
  const p = ups(i.p, "-p");
  const notes: string[] = [];
  const numbers: Rec = { overrideVisible: p.env.LOADOUT_HEADLESS === "1", interactive: "run", platform: i.platform };
  if (!numbers.overrideVisible) notes.push("LOADOUT_HEADLESS=1 not visible in the -p hook env");
  const names = ["CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SESSION_ATTENDED"];
  let go: boolean;
  if (i.tui === NOT_WIN32) {
    numbers.interactive = NOT_WIN32;
    numbers.signals = Object.fromEntries(names.map((n) => [n, { p: str(p.env[n]), tui: null }]));
    const ep = str(p.env.CLAUDE_CODE_ENTRYPOINT);
    go = ep !== undefined && ep !== "cli";
    notes.push("interactive side n/a on win32 (no tmux); -p arm only");
  } else {
    const t = ups(i.tui, "tui");
    numbers.signals = Object.fromEntries(names.map((n) => [n, { p: str(p.env[n]), tui: str(t.env[n]) }]));
    const stdinOnlyIn = {
      p: p.keys.filter((k) => !t.keys.includes(k)),
      tui: t.keys.filter((k) => !p.keys.includes(k)),
    };
    numbers.stdinOnlyIn = stdinOnlyIn;
    numbers.mcpEntrypoint = { p: str(p.mcpEnv.CLAUDE_CODE_ENTRYPOINT), tui: str(t.mcpEnv.CLAUDE_CODE_ENTRYPOINT) };
    numbers.otherEnvDiffs = [...new Set([...Object.keys(p.env), ...Object.keys(t.env)])]
      .filter((k) => !names.includes(k) && !k.startsWith("LOADOUT_") && p.env[k] !== t.env[k])
      .sort();
    const envDiffers = names.some((n) => p.env[n] !== t.env[n]);
    const stdinDiffers = stdinOnlyIn.p.length + stdinOnlyIn.tui.length > 0;
    const mcpDiffers = numbers.mcpEntrypoint && (numbers.mcpEntrypoint as Rec).p !== (numbers.mcpEntrypoint as Rec).tui;
    go = envDiffers || stdinDiffers || !!mcpDiffers;
    if (!go) notes.push("no headless signal: env, stdin keys and MCP env are identical in -p and interactive");
  }
  if (go) notes.push("observed, undocumented; keep LOADOUT_HEADLESS=1 as an override");
  return { verdict: go ? "go" : "no-go", notes, numbers };
}

export const s14: Spike = {
  id: "S14",
  fallback: "LOADOUT_HEADLESS=1 documented for CI (ARCH §12.7); propagation proven in numbers.overrideVisible",
  async prepare() {
    return { probe: await hostProbe(), numbers: {} };
  },
  async runOnce({ sb, probe, token }) {
    const hook = (event: string) => cmdHook(probe, sb.fixtures, event, { args: ["--env-allow", ALLOW] });
    await installProbe(sb, probe, { hooks: { SessionStart: [hook("SessionStart")], UserPromptSubmit: [hook("UserPromptSubmit")] } }, undefined, undefined, ["--env-allow", ALLOW]);
    await seedOnboarding(sb);
    await hookOut(sb, "UserPromptSubmit", BLOCK); // the block means no model call: $0
    const nonce = "s14-" + crypto.randomUUID().slice(0, 8);

    const s = await runSession({ env: sandboxEnv(sb, process.platform, token, { LOADOUT_HEADLESS: "1" }), cwd: sb.project, turns: [nonce], timeoutMs: 60000 });
    const p = await saveSession(sb, "p", s);
    if (s.timedOut) throw new Error("harness: -p session timed out");
    if (!s.results.length) throw new Error("harness: -p session had no result"); // is_error is expected after a block (Pitfall 9)

    let tui: Side | typeof NOT_WIN32 = NOT_WIN32;
    if (process.platform !== "win32") {
      const t = await startTui({ cwd: sb.project, env: sandboxEnv(sb, process.platform, token) });
      try {
        await waitReady(t);
        await t.type(nonce);
        await t.waitFor(async () => (await readJsonl(join(sb.fixtures, "hooks.jsonl"))).some((h) => h.event === "UserPromptSubmit"), 30000, "tui UserPromptSubmit hook");
      } finally {
        try {
          await writeFileAtomic(join(sb.fixtures, "tui.screen.txt"), await t.capture());
        } catch {} // screen is a nicety
        await t.stop();
      }
      tui = await saveSession(sb, "tui");
    }
    return judge({ p, tui, platform: process.platform });
  },
};
