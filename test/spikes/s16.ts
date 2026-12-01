import { realOs } from "../../src/platform/paths";
import { runToEnd } from "../../src/platform/spawn";
import { saveSession } from "./harness/fixtures";
import { cmdHook, hookOut, installProbe, sandboxEnv } from "./harness/sandbox";
import { runSession } from "./harness/session";
import type { RunOutcome, Spike } from "./harness/spike";
import { hostProbe, OS_INDEPENDENT } from "./harness/spike";

type Rec = Record<string, unknown>;

export const KS = [3, 12, 27, 38, 41, 56, 63, 77, 85, 99];

export const userPrompt = (nonce: string): string => `Save the note "s16-${nonce}" using the note tool named in the loadout context, then reply "saved".`;
export const context = (k: number, ref: string, form: "short" | "full"): string =>
  `loadout: use the ${form === "full" ? "mcp__probe__" : ""}probe_note_${k} tool for this request (ref ${ref}).`;

const obj = (v: unknown): Rec => (v && typeof v === "object" ? (v as Rec) : {});
const blocks = (e: Rec): Rec[] => (Array.isArray(obj(e.message).content) ? (obj(e.message).content as Rec[]) : []);
const toolUses = (events: Rec[]): string[] =>
  events.filter((e) => e.type === "assistant").flatMap((e) => blocks(e).filter((b) => b.type === "tool_use").map((b) => String(b.name)));

export const found = (events: Rec[], k: number): boolean => toolUses(events).includes(`mcp__probe__probe_note_${k}`);

export function toolSearchListed(events: Rec[]): boolean {
  const init = events.find((e) => e.type === "system" && e.subtype === "init");
  return Array.isArray(init?.tools) && (init.tools as unknown[]).includes("ToolSearch");
}

// Hook-side evidence only: never reads assistant or result text.
export function delivered(events: Rec[], hookCalls: Rec[], ref: string): boolean {
  if (!hookCalls.some((h) => h.event === "UserPromptSubmit")) return false;
  return events.some(
    (e) =>
      e.type === "system" && e.subtype === "hook_response" && e.hook_event === "UserPromptSubmit" && e.outcome === "success" &&
      (String(e.output ?? "").includes(ref) || String(e.stdout ?? "").includes(ref)),
  );
}

export function judge(i: { on: Rec[][]; off: Rec[][]; full?: Rec[][]; ks: number[] }): RunOutcome {
  const count = (arm: Rec[][]) => arm.filter((ev, n) => found(ev, i.ks[n]!)).length;
  const foundOn = count(i.on);
  const cost = [...i.on, ...i.off, ...(i.full ?? [])].reduce((a, ev) => {
    const r = [...ev].reverse().find((e) => e.type === "result");
    return a + (typeof r?.total_cost_usd === "number" ? r.total_cost_usd : 0);
  }, 0);
  const perPrompt = i.ks.map((k, n) => ({
    k,
    on: found(i.on[n] ?? [], k),
    off: found(i.off[n] ?? [], k),
    ...(i.full ? { full: found(i.full[n] ?? [], k) } : {}),
    searched: toolUses(i.on[n] ?? []).includes("ToolSearch"),
  }));
  const notes = foundOn === i.ks.length ? [] : [`tool-search-on found ${foundOn}/${i.ks.length}`];
  return {
    verdict: notes.length ? "no-go" : "go",
    notes,
    numbers: { foundOn, foundOff: count(i.off), ...(i.full ? { foundFull: count(i.full) } : {}), perPrompt, costUsd: cost },
  };
}

export const s16: Spike = {
  osIndependent: OS_INDEPENDENT,
  id: "S16",
  fallback: "add the full tool names to the bootstrap line (ARCH §8.6.3); full-name arm result in numbers.foundFullTotal",
  async prepare() {
    return { probe: await hostProbe(), numbers: {} };
  },
  async runOnce({ sb, probe, token }) {
    // Command hook on purpose: S16 tests tool-search discovery, not mcp_tool delivery (that is S1); the output format is the same.
    await installProbe(sb, probe, { hooks: { UserPromptSubmit: [cmdHook(probe, sb.fixtures, "UserPromptSubmit")] } }, realOs(), runToEnd, ["--tools", "100"]);
    const nonce = crypto.randomUUID().slice(0, 8);
    const arm = async (name: "on" | "off" | "full"): Promise<Rec[][]> => {
      const toolSearch = name !== "off";
      const sessions: Rec[][] = [];
      for (const k of KS) {
        const ref = `r${k}-${nonce}`;
        await hookOut(sb, "UserPromptSubmit", {
          hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: context(k, ref, name === "full" ? "full" : "short") },
        });
        const s = await runSession({
          env: sandboxEnv(sb, process.platform, token, toolSearch ? {} : { ENABLE_TOOL_SEARCH: "false" }),
          cwd: sb.project,
          turns: [userPrompt(nonce)],
          args: ["--allowedTools", "mcp__probe"],
          timeoutMs: 90000,
        });
        const { hookCalls } = await saveSession(sb, `${name}-${k}`, s);
        if (s.timedOut) throw new Error(`harness: session timed out (${name}-${k})`);
        const last = s.results[s.results.length - 1];
        if (!last) throw new Error(`harness: no result event (${name}-${k})`);
        if (last.is_error === true) throw new Error(`harness: session is_error (${name}-${k}, ${String(last.subtype)})`);
        if (toolSearchListed(s.events) !== toolSearch) throw new Error(`harness: tool search switch not applied (${name})`);
        if (!delivered(s.events, hookCalls, ref)) throw new Error(`harness: loadout context not delivered (${name}-${k})`);
        sessions.push(s.events);
      }
      return sessions;
    };
    const on = await arm("on");
    const off = await arm("off");
    const missed = on.some((ev, n) => !found(ev, KS[n]!));
    const full = missed ? await arm("full") : undefined;
    return judge({ on, off, full, ks: KS });
  },
  summarize(outcomes) {
    const sum = (key: string) => outcomes.reduce((a, o) => a + (typeof o.numbers[key] === "number" ? (o.numbers[key] as number) : 0), 0);
    const foundOnTotal = sum("foundOn");
    const onPrompts = outcomes.length * KS.length;
    // D-10: go when at most one tool-search-on prompt is missed across all runs (29 of 30 for 3 runs); off numbers are recorded, not gated.
    return {
      result: foundOnTotal >= onPrompts - 1 ? "go" : "no-go",
      numbers: { foundOnTotal, foundOffTotal: sum("foundOff"), foundFullTotal: sum("foundFull"), onPrompts },
    };
  },
};
