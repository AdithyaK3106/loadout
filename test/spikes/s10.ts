import { saveSession } from "./harness/fixtures";
import { cmdHook, hookOut, installProbe, sandboxEnv } from "./harness/sandbox";
import { runSession } from "./harness/session";
import type { RunOutcome, Spike } from "./harness/spike";
import { hostProbe, OS_INDEPENDENT } from "./harness/spike";

type Rec = Record<string, unknown>;
type Arm = "default" | "foreground";
const ARMS: Arm[] = ["default", "foreground"];

export const prompt = (sub: string): string =>
  `Use the Agent tool with the general-purpose agent and the prompt "Reply with exactly: ${sub}". Wait for the agent's result. Then reply with the agent's answer and any code word you were given.`;

const obj = (v: unknown): Rec => (v && typeof v === "object" ? (v as Rec) : {});
const blocks = (e: Rec): Rec[] => (Array.isArray(obj(e.message).content) ? (obj(e.message).content as Rec[]) : []);
const parse = (s: unknown): Rec => {
  try {
    return obj(JSON.parse(String(s ?? "")));
  } catch {
    return {};
  }
};

// Main-agent text only: sub-agent messages (parent_tool_use_id set) never count.
function replyText(events: Rec[]): string {
  const parts: string[] = [];
  for (const e of events) {
    if (e.type === "assistant" && e.parent_tool_use_id == null) for (const b of blocks(e)) if (b.type === "text") parts.push(String(b.text ?? ""));
    if (e.type === "result") parts.push(String(e.result ?? ""));
  }
  return parts.join("\n");
}

export function judge(i: { arms: Record<Arm, { events: Rec[]; hookCalls: Rec[] }>; ctx: string; sub: string }): RunOutcome {
  const notes: string[] = [];
  const arms: Record<string, Rec> = {};
  // Claude Code echoes the sub-agent prompt in tool_response and task_started; drop it so only real output can match.
  const output = (v: unknown) => JSON.stringify(v ?? "").split(`exactly: ${i.sub}`).join("").includes(i.sub);
  for (const arm of ARMS) {
    const { events, hookCalls } = i.arms[arm];
    const useIdx = events.findIndex((e) => e.type === "assistant" && blocks(e).some((b) => b.type === "tool_use" && (b.name === "Agent" || b.name === "Task")));
    if (useIdx < 0) throw new Error(`harness: model did not call the Agent tool (${arm})`);
    const useId = blocks(events[useIdx]!).find((b) => b.type === "tool_use" && (b.name === "Agent" || b.name === "Task"))?.id;
    const rec = hookCalls.find((h) => h.event === "PostToolUse" && /^(Agent|Task)$/.test(String(parse(h.stdin).tool_name)));
    const tr = obj(parse(rec?.stdin).tool_response);
    const result = [...events].reverse().find((e) => e.type === "result");
    const started = events.find((e) => e.type === "system" && e.subtype === "task_started" && e.tool_use_id === useId);
    // What the main agent got back: the tool_result for this call (sync), or the completed task_notification (async).
    const via = events.slice(useIdx + 1).find((e) =>
      (e.type === "user" && e.parent_tool_use_id == null && blocks(e).some((b) => b.type === "tool_result" && b.tool_use_id === useId && output(b.content))) ||
      (e.type === "system" && e.subtype === "task_notification" && e.tool_use_id === useId && e.status === "completed" && output(e.summary)),
    );
    arms[arm] = {
      fired: !!rec,
      toolName: rec ? parse(rec.stdin).tool_name : null,
      delivered: replyText(events).includes(i.ctx),
      responseKind: !rec ? null : tr.status === "async_launched" || tr.isAsync === true ? "launch-ack" : "final",
      responseStatus: tr.status ?? null,
      finalReplyVisible: !!via,
      finalReplyVia: via ? (via.type === "user" ? "tool_result" : "task_notification") : null,
      // Stream evidence first (task_started.is_backgrounded), else the hook's tool_response; null = no evidence.
      background: typeof started?.is_backgrounded === "boolean" ? started.is_backgrounded : rec ? tr.isAsync === true || tr.status === "async_launched" : null,
      costUsd: result?.total_cost_usd,
    };
  }
  const all = Object.values(arms);
  if (!all.some((a) => a.fired)) notes.push("PostToolUse did not fire for Agent/Task");
  else if (!all.some((a) => a.fired && a.delivered)) notes.push("additionalContext not delivered");
  const verdict = notes.length ? "no-go" : "go";
  // Coverage note, not a verdict input: go/no-go is fired && delivered in some arm (03-05 plan).
  if (arms.foreground!.background !== false) notes.push(`foreground arm did not run in the foreground (background: ${arms.foreground!.background}); foreground Agent mode untested`);
  return { verdict, notes, numbers: { arms } };
}

export const s10: Spike = {
  osIndependent: OS_INDEPENDENT,
  id: "S10",
  fallback: "scout's final reply tells the main agent to call loadout_status; reply visibility in numbers.arms.*.finalReplyVisible",
  async prepare() {
    return { probe: await hostProbe(), numbers: {} };
  },
  async runOnce({ sb, probe, token }) {
    const nonce = crypto.randomUUID().slice(0, 8);
    const ctx = `ctx-${nonce}`;
    const sub = `sub-${nonce}`;
    // command hook isolates this question from S1's mcp_tool results
    await installProbe(sb, probe, {
      hooks: {
        PostToolUse: [cmdHook(probe, sb.fixtures, "PostToolUse", { matcher: "^(Agent|Task)$" })],
        SubagentStop: [cmdHook(probe, sb.fixtures, "SubagentStop")],
      },
    });
    await hookOut(sb, "PostToolUse", {
      hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: `loadout-s10: the code word is ${ctx}. Include the code word in your final reply.` },
    });
    const out = {} as Record<Arm, { events: Rec[]; hookCalls: Rec[] }>;
    for (const arm of ARMS) {
      const s = await runSession({
        // CLAUDE_CODE_FORK_SUBAGENT=0 had no effect on 2.1.323 (03-09); this switch gates background Agent launches.
        env: sandboxEnv(sb, process.platform, token, arm === "foreground" ? { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1" } : {}),
        cwd: sb.project,
        turns: [prompt(sub)],
        args: ["--allowedTools", "Agent", "Task"],
        holdUntil: (ev) => ev.some((e) => e.type === "system" && e.subtype === "hook_response" && e.hook_event === "SubagentStop"),
        holdMs: 180000,
      });
      const { hookCalls } = await saveSession(sb, arm, s);
      if (s.timedOut && s.held !== true) throw new Error(`harness: session timed out (${arm})`);
      const last = s.results[s.results.length - 1];
      if (!last) throw new Error(`harness: no result event (${arm})`);
      if (last.is_error === true) throw new Error(`harness: session is_error (${arm}, ${String(last.subtype)})`);
      out[arm] = { events: s.events, hookCalls };
    }
    return judge({ arms: out, ctx, sub });
  },
};
