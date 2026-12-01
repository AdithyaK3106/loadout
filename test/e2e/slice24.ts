import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { compile, DIST, hostTarget, LOADOUT_ENTRY, outName } from "../../scripts/build";
import { realOs } from "../../src/platform/paths";
import { runToEnd } from "../../src/platform/spawn";
import { claudeBin, gitProject, sandboxEnv, seedOnboarding } from "../spikes/harness/sandbox";
import type { RunOutcome, Spike } from "../spikes/harness/spike";
import { type SessionEvidence, session } from "./slice1";

const FAKE = resolve(import.meta.dir, "..", "fixtures", "mcp-fake.ts");
export const TURN = "+fake Use the fake server's echo tool, through loadout, to lowercase the text HELLO WORLD and tell me the result.";

// Pass rule (spec): the forced MCP server was activated, the main agent reached it through loadout_find or loadout_describe and loadout_call, and the downstream answer came back.
export function judgeSlice24(a: SessionEvidence): RunOutcome {
  const notes: string[] = [];
  const calls = a.mcpCalls.filter((c) => String(c.name).startsWith("mcp__loadout__loadout_"));
  const call = calls.find((c) => c.name === "mcp__loadout__loadout_call");
  const res = JSON.stringify(call?.result ?? "");
  if (!JSON.stringify(a.events).includes("MCP servers")) notes.push("the activation summary never mentioned MCP servers");
  if (!call) notes.push("the main agent never called loadout_call");
  else if (!/hello world/.test(res)) notes.push(`loadout_call did not return the lowercased text: ${res.slice(0, 120)}`);
  return { verdict: notes.length ? "no-go" : "go", notes, numbers: { loadoutCalls: calls.map((c) => String(c.name).replace("mcp__loadout__loadout_", "")) } };
}

export const slice24: Spike = {
  id: "E2E-slice24",
  async prepare() {
    await mkdir(DIST, { recursive: true });
    const out = join(DIST, outName("loadout", hostTarget()));
    await compile(LOADOUT_ENTRY, out);
    return { probe: out, numbers: {} };
  },
  async runOnce({ sb, probe, token }) {
    const home = join(sb.home, "loadout");
    await gitProject(sb);
    const env = { ...sandboxEnv(sb, process.platform), LOADOUT_HOME: home, CLAUDE_CONFIG_DIR: sb.cfg, LOADOUT_CLAUDE_BIN: claudeBin(realOs()), LOADOUT_ASSETS: "", LOADOUT_REGISTRY_DIR: "", LOADOUT_LEXICON_FILE: "" };
    const run = (args: string[]) => runToEnd(probe, args, { os: { ...realOs(), cwd: sb.project, env }, env });
    const r1 = await run(["install"]);
    if (r1.code !== 0) return { verdict: "no-go", notes: [`install failed: ${(r1.stderr || r1.stdout).slice(0, 200)}`], numbers: {} };
    // A user item points at the test server (bun runs its script); it lives in user-items, which installs keep.
    await mkdir(join(home, "registry", "user-items"), { recursive: true });
    await Bun.write(join(home, "registry", "user-items", "acme-fake.yaml"), `id: acme/fake\ntype: mcp\nname: Fake tools\nsummary: Test server with an echo tool that lowercases text\naliases: [fake]\ntags: [fake, echo]\nstacks: [any]\nphases: []\ntriggers: []\ntrust: vetted\ntier: dormant\nactivation:\n  mcp:\n    delivery: proxy\n    transport: stdio\n    command: ${JSON.stringify(process.execPath)}\n    args: ["run", ${JSON.stringify(FAKE)}]\n    risk: read\n`);
    const r2 = await run(["registry", "build"]);
    if (r2.code !== 0) return { verdict: "no-go", notes: [`registry build failed: ${(r2.stderr || r2.stdout).slice(0, 200)}`], numbers: {} };
    await seedOnboarding(sb);
    const a = await session(sb, token, "a", [TURN], 0.15);
    const o = judgeSlice24(a.ev);
    return { ...o, notes: [...o.notes, ...a.notes], numbers: { ...o.numbers, settled: a.settled, costUsd: a.cost } };
  },
};
