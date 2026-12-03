import { killTree, startProcess } from "../platform/spawn";
import { type Os, realOs } from "../platform/paths";

// Runs the user's own `claude` in print mode (their login, no hooks from settings, no MCP, no tools), so loadout needs no API key.
// Used by the semantic gate (§7.5) and by skill cards (DOGFOOD #44).
const PASS = /^(CLAUDE_CODE_|CLAUDE_CONFIG_DIR$|ANTHROPIC_|AWS_|GOOGLE_|CLOUD_ML_|VERTEX_|AZURE_)/; // credentials and routing for the user's provider
const PROVIDER = /^(CLAUDE_CODE_USE_(BEDROCK|VERTEX|FOUNDRY)|ANTHROPIC_BASE_URL)$/;
const clean = (s: string, n: number) => s.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, n);

export interface ClaudeOpts { os?: Os; bin?: string; timeoutMs?: number; model: string; budgetUsd: number; system?: string }
export type ClaudeOut<T> = { value: T; costUsd: number } | { why: string; costUsd?: number };

export async function claudeJson<T>(input: string, schema: object, o: ClaudeOpts): Promise<ClaudeOut<T>> {
  const os = o.os ?? realOs();
  const env: Record<string, string> = Object.fromEntries(Object.entries(os.env).filter(([k, v]) => v !== undefined && PASS.test(k)) as [string, string][]);
  const model = Object.keys(env).some((k) => PROVIDER.test(k)) ? [] : ["--model", o.model]; // another provider may lack the alias: use its default
  let child;
  try {
    child = startProcess(o.bin ?? os.env.LOADOUT_CLAUDE_BIN ?? "claude", [
      "-p", "--setting-sources", "", "--strict-mcp-config", "--no-session-persistence", "--disable-slash-commands", "--tools", "",
      ...model, ...(o.system ? ["--system-prompt", o.system] : []), "--output-format", "json", "--max-budget-usd", String(o.budgetUsd), "--json-schema", JSON.stringify(schema),
    ], { os, env });
  } catch {
    return { why: "claude could not be started" };
  }
  return new Promise<ClaudeOut<T>>((resolve) => {
    let out = "";
    let err = "";
    const timer = setTimeout(() => {
      if (child.pid) void killTree(child.pid, os).catch(() => {});
      resolve({ why: "timed out" });
    }, o.timeoutMs ?? 60_000);
    child.stdout!.setEncoding("utf8").on("data", (d) => (out += d));
    child.stdout!.on("error", () => {});
    child.stderr?.setEncoding("utf8").on("data", (d) => (err += d));
    child.stderr?.on("error", () => {});
    child.on("error", (e) => (clearTimeout(timer), resolve({ why: `spawn failed: ${e.message.slice(0, 80)}` })));
    child.on("close", () => {
      clearTimeout(timer);
      try {
        const r = JSON.parse(out) as { structured_output?: T; is_error?: boolean; total_cost_usd?: number; result?: unknown };
        resolve(!r.is_error && r.structured_output && typeof r.structured_output === "object" ? { value: r.structured_output, costUsd: r.total_cost_usd ?? 0 } : { why: `no structured answer (${clean(String(r.result ?? err), 120)})`, ...(r.total_cost_usd ? { costUsd: r.total_cost_usd } : {}) });
      } catch {
        resolve({ why: `not json: ${clean(out || err, 120)}` });
      }
    });
    child.stdin!.on("error", () => {});
    child.stdin!.end(input); // on stdin: a command line has length and newline limits on Windows
  });
}
