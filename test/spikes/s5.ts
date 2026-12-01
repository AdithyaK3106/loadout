import { saveSession } from "./harness/fixtures";
import { cmdHook, installProbe, sandboxEnv } from "./harness/sandbox";
import { runSession } from "./harness/session";
import type { RunOutcome, Spike } from "./harness/spike";
import { hostProbe } from "./harness/spike";

type Rec = Record<string, unknown>;

export const passPrompt = (nonce: string): string => `Use the Bash tool to run exactly this command, then reply "done": echo ok-${nonce}`;
export const failPrompt = (nonce: string): string => `Use the Bash tool to run exactly this command, then reply "done": sh -c 'echo bad-${nonce}; exit 7'`;

const obj = (v: unknown): Rec => (v && typeof v === "object" ? (v as Rec) : {});
const parse = (s: unknown): Rec => {
  try {
    return obj(JSON.parse(String(s ?? "")));
  } catch {
    return {};
  }
};

function bashRan(events: Rec[], marker: string): boolean {
  return events.some(
    (e) =>
      e.type === "assistant" &&
      Array.isArray(obj(e.message).content) &&
      (obj(e.message).content as Rec[]).some((c) => c.type === "tool_use" && c.name === "Bash" && String(obj(c.input).command ?? "").includes(marker)),
  );
}

const codeKey = (r: Rec) => Object.keys(r).find((k) => /exit|code|status/i.test(k) && typeof r[k] === "number");

export function judge(i: { events: Rec[]; hookCalls: Rec[]; nonce: string }): RunOutcome {
  const ok = `ok-${i.nonce}`;
  const bad = `bad-${i.nonce}`;
  if (!bashRan(i.events, ok)) throw new Error("harness: model did not run the passing command");
  const result = [...i.events].reverse().find((e) => e.type === "result");
  const notes: string[] = [];
  const recs = (event: string, marker: string) => i.hookCalls.filter((h) => h.event === event && String(h.stdin ?? "").includes(marker));

  const passRec = recs("PostToolUse", ok)[0];
  const passResp = obj(parse(passRec?.stdin).tool_response);

  let fail: Rec = { event: null, exitCode: null, outputVisible: false };
  const failEv = recs("PostToolUseFailure", bad)[0];
  const failPost = recs("PostToolUse", bad)[0];
  if (failEv) {
    const err = String(parse(failEv.stdin).error ?? "");
    const m = /\bExit code (\d+)\b/.exec(err);
    fail = { event: "PostToolUseFailure", exitCode: m ? Number(m[1]) : null, outputVisible: String(failEv.stdin).includes(bad), errorFirstLine: err.split("\n")[0] };
  } else if (failPost) {
    const r = obj(parse(failPost.stdin).tool_response);
    const k = codeKey(r);
    fail = { event: "PostToolUse", exitCode: k ? r[k] : null, outputVisible: String(failPost.stdin).includes(bad), responseKeys: Object.keys(r) };
  }
  const pk = codeKey(passResp);
  if (fail.exitCode !== 7) notes.push(bashRan(i.events, bad) ? "exit code not derivable" : "model did not run the failing command");
  else if (pk && passResp[pk] === 7) notes.push("pass and fail not distinguishable");
  if (!passRec) notes.push("no PostToolUse record for the passing command");

  return {
    verdict: notes.length ? "no-go" : "go",
    notes,
    numbers: { fail, pass: { event: passRec ? "PostToolUse" : null, responseKeys: Object.keys(passResp) }, costUsd: result?.total_cost_usd },
  };
}

export const s5: Spike = {
  id: "S5",
  fallback: "match test-runner output patterns (ARCH §7.5); failing output visibility in numbers.fail.outputVisible",
  async prepare() {
    return { probe: await hostProbe(), numbers: {} };
  },
  async runOnce({ sb, probe, token }) {
    await installProbe(sb, probe, {
      hooks: {
        PostToolUse: [cmdHook(probe, sb.fixtures, "PostToolUse", { matcher: "Bash" })],
        PostToolUseFailure: [cmdHook(probe, sb.fixtures, "PostToolUseFailure", { matcher: "Bash" })],
      },
    });
    const nonce = crypto.randomUUID().slice(0, 8);
    const s = await runSession({
      env: sandboxEnv(sb, process.platform, token),
      cwd: sb.project,
      turns: [passPrompt(nonce), failPrompt(nonce)],
      args: ["--allowedTools", "Bash(echo *)", "Bash(sh -c *)"],
    });
    const { hookCalls } = await saveSession(sb, "session", s);
    if (s.timedOut) throw new Error("harness: session timed out");
    const last = s.results[s.results.length - 1];
    if (!last) throw new Error("harness: no result event");
    if (last.is_error === true) throw new Error(`harness: session is_error (${String(last.subtype)})`);
    return judge({ events: s.events, hookCalls, nonce });
  },
};
