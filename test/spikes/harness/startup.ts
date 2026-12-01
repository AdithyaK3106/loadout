import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { killTree, runToEnd, startProcess } from "../../../src/platform/spawn";

export function pct(samples: number[], p: number): number {
  const s = [...samples].sort((a, b) => a - b);
  const v = s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]!;
  return Math.round(v * 10) / 10;
}

async function mcpInitOnce(probe: string, dir: string): Promise<number> {
  const c = startProcess(probe, ["mcp", "--dir", dir]);
  const closed = new Promise<void>((r) => c.on("close", () => r()));
  const first = new Promise<number>((resolve, reject) => {
    c.on("error", reject);
    c.on("close", (code) => reject(new Error(`probe mcp exited ${code} before replying`))); // no-op after resolve
    c.stdout!.once("data", () => resolve(performance.now()));
  });
  c.stdin!.on("error", () => {});
  const t0 = performance.now();
  c.stdin!.write(
    JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "startup", version: "0" } },
    }) + "\n",
  );
  const t1 = await first;
  c.stdin!.end();
  const timer = setTimeout(() => killTree(c.pid!).catch(() => {}), 3000);
  await closed;
  clearTimeout(timer);
  return t1 - t0;
}

export async function measureStartup(probe: string, n = 20) {
  const dir = await mkdtemp(join(tmpdir(), "loadout-startup-"));
  try {
    const hook: number[] = [];
    const mcp: number[] = [];
    for (let i = 0; i < n; i++) {
      const t0 = performance.now();
      const r = await runToEnd(probe, ["hook", "Startup", "--dir", dir], { input: "{}" });
      hook.push(performance.now() - t0);
      if (r.code !== 0) throw new Error(`probe hook exited ${r.code}: ${r.stderr}`);
    }
    for (let i = 0; i < n; i++) mcp.push(await mcpInitOnce(probe, dir));
    return {
      n,
      hookMsP50: pct(hook, 50), hookMsP95: pct(hook, 95),
      mcpInitMsP50: pct(mcp, 50), mcpInitMsP95: pct(mcp, 95),
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
