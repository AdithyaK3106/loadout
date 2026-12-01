import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { saveSession } from "./harness/fixtures";
import { cmdHook, installProbe, sandboxEnv } from "./harness/sandbox";
import { runSession } from "./harness/session";
import type { Spike } from "./harness/spike";
import { hostProbe, OS_INDEPENDENT } from "./harness/spike";

type Rec = Record<string, unknown>;

// go = the PostToolUse tool_response for the agent call is final (not an async launch ack).
export function judgeS18(postToolResponses: unknown[]): { verdict: "go" | "no-go"; responseKind: "final" | "launch-ack" } {
  const v = postToolResponses[0];
  let tr: Rec = {};
  try {
    const o = typeof v === "string" ? JSON.parse(v) : v;
    if (o && typeof o === "object") tr = o as Rec;
  } catch {}
  const ack = tr.status === "async_launched" || tr.isAsync === true;
  return { verdict: ack ? "no-go" : "go", responseKind: ack ? "launch-ack" : "final" };
}

export const s18: Spike = {
  osIndependent: OS_INDEPENDENT,
  id: "S18",
  fallback: "deferred delivery after async_launched stays the primary path (D-S1-3)",
  async prepare() {
    return { probe: await hostProbe(), numbers: {} };
  },
  async runOnce({ sb, probe, token }) {
    const sub = `sub-${crypto.randomUUID().slice(0, 8)}`;
    await mkdir(join(sb.cfg, "agents"), { recursive: true });
    await writeFile(join(sb.cfg, "agents", "s18-scout.md"), `---\nname: s18-scout\ndescription: Replies with a code word.\nbackground: false\n---\nReply with exactly the code word you are given.\n`);
    await installProbe(sb, probe, { hooks: { PostToolUse: [cmdHook(probe, sb.fixtures, "PostToolUse", { matcher: "^(Agent|Task)$" })] } });
    // No CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: frontmatter alone is under test.
    const s = await runSession({
      env: sandboxEnv(sb, process.platform, token),
      cwd: sb.project,
      turns: [`Use the Agent tool with subagent_type "s18-scout" and the prompt "Reply with exactly: ${sub}". Then reply with the agent's answer.`],
      args: ["--allowedTools", "Agent", "Task"],
    });
    const { hookCalls } = await saveSession(sb, "frontmatter", s);
    if (s.timedOut) throw new Error("harness: session timed out");
    const last = s.results[s.results.length - 1];
    if (!last) throw new Error("harness: no result event");
    if (last.is_error === true) throw new Error(`harness: session is_error (${String(last.subtype)})`);
    const rec = hookCalls.find((h) => h.event === "PostToolUse");
    if (!rec) throw new Error("harness: PostToolUse did not fire for Agent/Task");
    const tr = (JSON.parse(String(rec.stdin)) as Rec).tool_response;
    const { verdict, responseKind } = judgeS18([tr]);
    return { verdict, notes: [], numbers: { responseKind, responseStatus: (tr as Rec | undefined)?.status ?? null, costUsd: last.total_cost_usd } };
  },
};
