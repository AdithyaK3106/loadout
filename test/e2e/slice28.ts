import { mkdir, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { compile, DIST, hostTarget, LOADOUT_ENTRY, outName } from "../../scripts/build";
import type { RunOutcome, Spike } from "../spikes/harness/spike";
import { session, setup } from "./slice1";
import { TURN } from "./slice10";

// Pass rule (spec): on real Claude Code, the subagent that loadout launched for a phase is recognised (SubagentStart bound its agent_id),
// and the Edit/Write/Bash calls it then made carried that same id (PreToolUse), so a guard can tell a phase from any other agent.
export interface Ev { kind: string; data: Record<string, unknown> }

export function judgeSlice28(events: Ev[]): RunOutcome {
  const phase = events.filter((e) => e.kind === "phase");
  const bound = phase.filter((e) => e.data.status === "bound");
  const tools = phase.filter((e) => e.data.status === "tool" && e.data.allowed !== false); // calls the guard allowed
  const notes: string[] = [];
  if (!bound.length) notes.push("no phase agent was bound at SubagentStart");
  if (bound.length && !tools.length) notes.push("a phase was bound but none of its edit or shell calls carried its agent_id");
  const boundKeys = new Set(bound.map((e) => e.data.phase));
  if (tools.some((e) => !boundKeys.has(e.data.phase))) notes.push("a tool call was attributed to a phase that was never bound");
  return { verdict: notes.length ? "no-go" : "go", notes, numbers: { bound: bound.length, tools: tools.length, phases: [...boundKeys] } };
}

export async function readEvents(home: string): Promise<Ev[]> {
  const root = join(home, "events");
  const out: Ev[] = [];
  for (const d of await readdir(root).catch(() => [] as string[]))
    for (const f of await readdir(join(root, d)).catch(() => [] as string[]))
      for (const l of (await readFile(join(root, d, f), "utf8")).split("\n")) try { out.push(JSON.parse(l)); } catch {}
  return out;
}

export const slice28: Spike = {
  id: "E2E-slice28",
  async prepare() {
    await mkdir(DIST, { recursive: true });
    const out = join(DIST, outName("loadout", hostTarget()));
    await compile(LOADOUT_ENTRY, out);
    return { probe: out, numbers: {} };
  },
  async runOnce({ sb, probe, token }) {
    await setup(sb, probe, false, []);
    const a = await session(sb, token, "a", [TURN], 0.8);
    const o = judgeSlice28(await readEvents(join(sb.home, "loadout")));
    return { ...o, notes: [...o.notes, ...a.notes], numbers: { ...o.numbers, settled: a.settled, costUsd: a.cost } };
  },
};
