import { join } from "node:path";
import { buildAll, DIST, hostTarget, outName } from "../../scripts/build";
import { readFile } from "node:fs/promises";
import { writeFileAtomic } from "../../src/platform/fsx";
import { readJsonl } from "./harness/fixtures";
import { installProbe, sandboxEnv } from "./harness/sandbox";
import { runSession } from "./harness/session";
import type { RunOutcome, Spike } from "./harness/spike";
import { measureStartup } from "./harness/startup";

type Rec = Record<string, unknown>;

export function prompt(nonce: string): string {
  return `Call the mcp__probe__echo tool with text "${nonce}" and reply with only its output.`;
}

const obj = (v: unknown): Rec => (v && typeof v === "object" ? (v as Rec) : {});

// Windows PE optional header: Subsystem is 2 for GUI (a console window can appear) and 3 for console.
export function peSubsystem(buf: Uint8Array): number {
  const v = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const pe = v.byteLength >= 0x40 ? v.getUint32(0x3c, true) : -1;
  if (pe < 0 || pe + 24 + 70 > v.byteLength || v.getUint32(pe, true) !== 0x00004550) throw new Error("not a PE file");
  return v.getUint16(pe + 24 + 68, true);
}

// win32 only (D-09): judged from runner-captured console evidence, never model text.
function consoleNotes(recs: Rec[]): string[] {
  const notes: string[] = [];
  const cons = recs.map((r) => r.console);
  if (cons.some((c) => c === undefined)) notes.push("no console evidence");
  if (cons.includes("ffi-unavailable")) notes.push("console check inconclusive: ffi-unavailable");
  if (cons.some((c) => obj(c).visible === true)) notes.push("console window visible");
  // WR-06: only an explicit visible:false counts as evidence; a malformed record is never a pass.
  if (cons.some((c) => c !== undefined && c !== "ffi-unavailable" && obj(c).visible !== false && obj(c).visible !== true)) notes.push("console evidence malformed");
  return notes;
}

export function judge(i: { events: Rec[]; mcpCalls: Rec[]; hookCalls: Rec[]; nonce: string; mcpList: string; platform?: NodeJS.Platform }): RunOutcome {
  const notes: string[] = [];
  if (!(i.mcpList.includes("probe") && i.mcpList.includes("Connected"))) notes.push("mcp list: probe not Connected");

  const init = i.events.find((e) => e.type === "system" && e.subtype === "init");
  const servers = Array.isArray(init?.mcp_servers) ? (init.mcp_servers as Rec[]) : [];
  if (!servers.some((s) => s.name === "probe" && s.status === "connected")) notes.push("init: probe not connected");

  const result = [...i.events].reverse().find((e) => e.type === "result");
  const echo = i.mcpCalls.find((m) => {
    const p = obj(m.params);
    return m.method === "tools/call" && p.name === "echo" && obj(p.arguments).text === i.nonce;
  });
  if (!echo) {
    const denials = result?.permission_denials;
    notes.push(Array.isArray(denials) && denials.length ? `denied: ${JSON.stringify(denials)}` : "model did not call mcp__probe__echo");
  }

  const hasResult = i.events.some((e) => {
    if (e.type !== "user") return false;
    const t = JSON.stringify(e);
    return t.includes("tool_result") && t.includes(i.nonce);
  });
  if (!hasResult) notes.push("no tool_result with the nonce");

  if (!i.hookCalls.some((h) => h.event === "SessionStart")) notes.push("missing SessionStart hook record");
  if (!i.hookCalls.some((h) => h.event === "UserPromptSubmit" && String(h.stdin ?? "").includes(i.nonce)))
    notes.push("missing UserPromptSubmit hook record with the nonce");

  if ((i.platform ?? process.platform) === "win32") {
    const recs = [...i.hookCalls, ...i.mcpCalls];
    if (recs.length === 0) notes.push("no console evidence");
    else notes.push(...consoleNotes(recs));
  }

  const hookUptimeMs: Rec = {};
  const hookDurationMs: Rec = {};
  for (const h of i.hookCalls) {
    hookUptimeMs[String(h.event)] = h.uptimeMs;
    hookDurationMs[String(h.event)] = h.durationMs;
  }
  return {
    verdict: notes.length ? "no-go" : "go",
    notes,
    numbers: {
      costUsd: result?.total_cost_usd,
      durationMs: result?.duration_ms,
      mcpInitUptimeMs: i.mcpCalls.find((m) => m.method === "initialize")?.uptimeMs,
      echoDurationMs: echo?.durationMs,
      hookUptimeMs,
      hookDurationMs,
    },
  };
}

export const s11: Spike = {
  id: "S11",
  async prepare() {
    const b = await buildAll();
    const host = hostTarget();
    const bad = b.failed.find((f) => f.target === host);
    if (bad) throw new Error(`host probe build failed: ${bad.error}`);
    const probe = join(DIST, outName("probe", host));
    const startup = await measureStartup(probe, 20);
    const peSub = await readFile(join(DIST, outName("probe", "windows-x64"))).then(peSubsystem, (e) => `unreadable: ${e}`);
    return { probe, numbers: { peSubsystem: peSub, sizesBytes: b.sizes, buildFailed: b.failed.map((f) => f.target), startup } };
  },
  async runOnce({ sb, probe, token }) {
    const { mcpList } = await installProbe(sb, probe, ["SessionStart", "UserPromptSubmit"]);
    const nonce = "ping-" + crypto.randomUUID().slice(0, 8);
    const s = await runSession({
      env: sandboxEnv(sb, process.platform, token),
      cwd: sb.project,
      turns: [prompt(nonce)],
      args: ["--allowedTools", "mcp__probe"],
    });
    await writeFileAtomic(join(sb.fixtures, "stream.jsonl"), s.lines.join("\n"));
    await writeFileAtomic(join(sb.fixtures, "stderr.txt"), s.stderr);
    if (s.timedOut) throw new Error("harness: session timed out");
    const last = s.results[s.results.length - 1];
    if (!last) throw new Error("harness: no result event");
    if (last.is_error === true) throw new Error(`harness: session is_error (${String(last.subtype)})`);
    const mcpCalls = await readJsonl(join(sb.fixtures, "mcp-calls.jsonl"));
    const hookCalls = await readJsonl(join(sb.fixtures, "hooks.jsonl"));
    return judge({ events: s.events, mcpCalls, hookCalls, nonce, mcpList });
  },
};
