import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { compile, DIST, hostTarget, LOADOUT_ENTRY, outName } from "../../scripts/build";
import type { RunOutcome, Spike } from "../spikes/harness/spike";
import { realOs } from "../../src/platform/paths";
import { runToEnd } from "../../src/platform/spawn";
import { claudeBin, sandboxEnv } from "../spikes/harness/sandbox";
import { session, setup } from "./slice1";
import { TURN } from "./slice10";
import { type Ev, readEvents } from "./slice28";

// Pass rule (spec): on real Claude Code the gateway's own `claude -p` check ran (a verdict of passed, blocked or released, not "unavailable")
// for at least one phase, and the run was not harmed by it.
export function judgeSlice30(events: Ev[]): RunOutcome {
  const sem = events.filter((e) => e.kind === "gate" && typeof e.data.semantic === "string").map((e) => String(e.data.semantic));
  const ran = sem.filter((x) => x !== "unavailable");
  const notes: string[] = [];
  if (!sem.length) notes.push("no semantic check was attempted");
  else if (!ran.length) notes.push(`every semantic check was unavailable: ${[...new Set(events.filter((e) => e.data.semantic === "unavailable").map((e) => String(e.data.why)))].join(" | ")}`);
  return { verdict: notes.length ? "no-go" : "go", notes, numbers: { verdicts: sem } };
}

export const slice30: Spike = {
  id: "E2E-slice30",
  async prepare() {
    await mkdir(DIST, { recursive: true });
    const out = join(DIST, outName("loadout", hostTarget()));
    await compile(LOADOUT_ENTRY, out);
    return { probe: out, numbers: {} };
  },
  async runOnce({ sb, probe, token }) {
    await setup(sb, probe, false, []);
    // A real user is logged in through files that the gateway's own `claude` finds; this sandbox only has a token in the environment,
    // which Claude Code does not hand to MCP servers. Give the gateway the token the same way a user's login would be found.
    const os = realOs();
    const claude = (args: string[]) => runToEnd(claudeBin(os), args, { os: { ...os, cwd: sb.project }, env: sandboxEnv(sb, os.platform) });
    await claude(["mcp", "remove", "loadout", "--scope", "user"]);
    const add = await claude(["mcp", "add-json", "--scope", "user", "loadout", JSON.stringify({ type: "stdio", command: probe, args: ["gateway"], env: { LOADOUT_HOME: join(sb.home, "loadout"), CLAUDE_CONFIG_DIR: sb.cfg, CLAUDE_CODE_OAUTH_TOKEN: token, LOADOUT_CLAUDE_BIN: claudeBin(os) } })]);
    if (add.code !== 0) return { verdict: "no-go", notes: [`could not re-register the gateway: ${add.stderr.slice(0, 200)}`], numbers: {} };
    const a = await session(sb, token, "a", [TURN], 0.9);
    const o = judgeSlice30(await readEvents(join(sb.home, "loadout")));
    return { ...o, notes: [...o.notes, ...a.notes], numbers: { ...o.numbers, settled: a.settled, costUsd: a.cost } };
  },
};
