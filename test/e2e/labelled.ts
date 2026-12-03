// SIMPLIFY §13, layer two: headless `claude -p` over the labelled set, run by hand before a release.
//   bun test/e2e/labelled.ts [--limit N] [--model sonnet] [--max-usd 6]
// Linux/macOS only (the scout wrapper is a shell script). Uses the existing Claude Code login. The sessions load only the
// temporary project's settings (so an installed loadout's hooks stay out), plus the user's enabled plugins and MCP servers,
// so the tool list is the real one. Loadout's data and skill links go to a temporary folder.
import { cp, mkdir, mkdtemp, readFile, readdir, writeFile, chmod } from "node:fs/promises";
import { createInterface } from "node:readline";
import { spawn, spawnSync } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../../src/core/config";
import { score } from "../../src/core/eval/routing";
import { loadoutHooks } from "../../src/core/install/hooks";
import { startLine } from "../../src/core/start-check";
import { install } from "../../src/core/install/install";
import { realOs } from "../../src/platform/paths";

const ROOT = join(import.meta.dir, "..", "..");
const arg = (n: string, d: string) => (process.argv.includes(n) ? process.argv[process.argv.indexOf(n) + 1]! : d);
const limit = Number(arg("--limit", "999"));
const model = arg("--model", "sonnet");
const maxUsd = Number(arg("--max-usd", "6"));

type Case = { prompt: string; coding: boolean; expect: string[] };
const all = (JSON.parse(await readFile(join(ROOT, "evals", "labelled.json"), "utf8")) as { cases: Case[] }).cases;
// With --limit, coding and chat alternate so a short run still has both.
const mixed = all.filter((c) => c.coding).flatMap((c, i) => [c, all.filter((x) => !x.coding)[i]!]).filter(Boolean);
const cases = mixed.slice(0, limit);

const root = await mkdtemp(join(tmpdir(), "loadout-labelled-"));
const home = join(root, "loadout");
const cfg = join(root, "cfg");
const project = join(root, "project");
for (const d of [home, cfg, project, join(project, ".claude")]) await mkdir(d, { recursive: true });
const real = Bun.which("claude")!;
const wrapper = join(root, "claude-scout");
await writeFile(wrapper, `#!/bin/sh\nunset CLAUDE_CONFIG_DIR\nexec "${real}" "$@"\n`);
await chmod(wrapper, 0o755);

const files: Record<string, string> = {
  "utils.py": 'import re\n\ndef slugify(text):\n    return re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")\n',
  "billing.py": "def total(items):\n    return sum(i['price'] * i['qty'] for i in items)\n",
  "dates.py": "# date helpers\n",
  "main.py": "x = 0\nfor _ in range(3):\n    x += 1\nprint(x)\n",
  "cli.py": "import argparse\n\ndef main():\n    argparse.ArgumentParser().parse_args()\n",
  "server.py": "def main():\n    pass\n",
  "package.json": '{ "name": "demo", "version": "1.0.0" }\n',
};
for (const [f, text] of Object.entries(files)) await writeFile(join(project, f), text);
spawnSync("git", ["init", "-q"], { cwd: project });

const os = { ...realOs(), cwd: project, env: { ...process.env, LOADOUT_HOME: home, CLAUDE_CONFIG_DIR: cfg } };
await install({ os, run: async () => ({ code: 0, stdout: "2.1.334 (Claude Code)", stderr: "" }), log: () => {} });
// The real pinned content, as a user would have it after install.
for (const args of [["library", "sync"], ["registry", "build"]]) {
  const r = spawnSync(process.execPath, [join(ROOT, "src", "cli", "main.ts"), ...args], { cwd: project, env: os.env as NodeJS.ProcessEnv, encoding: "utf8" });
  if (r.status !== 0) console.log(`${args.join(" ")}: ${(r.stderr || r.stdout).slice(0, 300)}`);
}
const { hook_token } = await loadConfig(home);
const userSettings = await readFile(join(homedir(), ".claude", "settings.json"), "utf8").then(JSON.parse, () => ({}));
await writeFile(join(project, ".claude", "settings.json"), JSON.stringify({ hooks: loadoutHooks(hook_token), enabledPlugins: userSettings.enabledPlugins ?? {} }));
const mcp = join(root, "mcp.json");
await writeFile(mcp, JSON.stringify({ mcpServers: { loadout: { type: "stdio", command: process.execPath, args: [join(ROOT, "src", "cli", "main.ts"), "gateway"], alwaysLoad: true, env: { LOADOUT_HOME: home, CLAUDE_CONFIG_DIR: cfg, LOADOUT_CLAUDE_BIN: wrapper, LOADOUT_DEV: "1" } } } }));

const t0 = performance.now();
await startLine(os);
const startMs = Math.round(performance.now() - t0);

type Ev = Record<string, any>;
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE|LOADOUT|AI_AGENT)/.test(k))) as NodeJS.ProcessEnv;
async function session(prompt: string): Promise<{ events: Ev[]; hookMs: number[] }> {
  const child = spawn(real, ["-p", prompt, "--output-format", "stream-json", "--verbose", "--include-hook-events", "--no-session-persistence", "--model", model, "--setting-sources", "project,local", "--mcp-config", mcp, "--allowedTools", "mcp__loadout", "--max-turns", "2", "--max-budget-usd", "0.50"], { cwd: project, env, stdio: ["ignore", "pipe", "ignore"] });
  const events: Ev[] = [];
  const hookMs: number[] = [];
  const started = new Map<string, number>();
  createInterface({ input: child.stdout }).on("line", (l) => {
    try {
      const e = JSON.parse(l) as Ev;
      events.push(e);
      if (e.subtype === "hook_started") started.set(e.hook_id, performance.now());
      if (e.subtype === "hook_response" && started.has(e.hook_id)) hookMs.push(performance.now() - started.get(e.hook_id)!);
    } catch {}
  });
  const timer = setTimeout(() => child.kill("SIGKILL"), 180_000);
  await new Promise((r) => child.on("close", r));
  clearTimeout(timer);
  return { events, hookMs };
}

const jsonl = async (dir: string): Promise<Ev[]> => {
  const out: Ev[] = [];
  for (const f of await readdir(dir, { recursive: true }).catch(() => [] as string[])) if (f.endsWith(".jsonl")) for (const l of (await readFile(join(dir, f), "utf8")).split("\n")) if (l) out.push(JSON.parse(l));
  return out;
};

const rows: Ev[] = [];
let spent = 0;
for (const [i, c] of cases.entries()) {
  if (spent >= maxUsd) {
    console.log(`stopped at the $${maxUsd} cap after ${i} cases`);
    break;
  }
  const { events, hookMs } = await session(c.prompt);
  const init = events.find((e) => e.subtype === "init");
  const sid = String(init?.session_id ?? "");
  // A session that never reached the model (usage limit, login, crash) says nothing about routing: stop, never count it as a skip.
  const end = events.findLast((e) => e.type === "result");
  if (!end || !(Number(end.total_cost_usd) > 0)) throw new Error(`session ${i + 1} did not run: ${String(end?.result ?? end?.subtype ?? "no result event").slice(0, 200)}`);
  const uses = events.filter((e) => e.type === "assistant" && !e.parent_tool_use_id).flatMap((e) => e.message?.content ?? []).filter((b: Ev) => b.type === "tool_use").map((b: Ev) => String(b.name));
  const routed = uses.includes("mcp__loadout__loadout_route");
  const usd = events.reduce((m, e) => (e.type === "result" ? Math.max(m, Number(e.total_cost_usd ?? 0)) : m), 0);
  const mine = (await jsonl(join(home, "events"))).filter((e) => e.sid === sid || e.session_id === sid);
  const scoutUsd = mine.filter((e) => (e.kind ?? e.event) === "scout").reduce((n, e) => n + Number(e.cost_usd ?? e.data?.cost_usd ?? 0), 0);
  const state = await readFile(join(home, "state", "sessions", `${sid}.json`), "utf8").then(JSON.parse, () => ({}));
  const picked: string[] = state.last_plan ? Object.keys(state.last_plan.reasons ?? {}) : [];
  const loaded: string[] = state.active?.skills ?? [];
  spent += usd + scoutUsd;
  rows.push({ ...c, routed, first: uses[0] ?? null, usd, scoutUsd, picked: loaded.length ? loaded : picked, hookMs, tools: init?.tools?.length, servers: (init?.mcp_servers ?? []).map((s: Ev) => `${s.name}:${s.status}`) });
  if (i === 0) console.log(`tools in the session: ${rows[0]!.tools}; MCP: ${rows[0]!.servers.join(", ")}; event keys: ${Object.keys(mine[0] ?? {}).join(",")}`);
  console.log(`${i + 1}/${cases.length} ${c.coding ? "code" : "chat"} routed=${routed} first=${uses[0] ?? "-"} loaded=[${rows.at(-1)!.picked.join(",")}] $${usd.toFixed(3)}+${scoutUsd.toFixed(4)} :: ${c.prompt.slice(0, 60)}`);
}

const coding = rows.filter((r) => r.coding);
const chat = rows.filter((r) => !r.coding);
const pct = (n: number, d: number) => (d ? Math.round((1000 * n) / d) / 10 : 0);
const hook = rows.flatMap((r) => r.hookMs as number[]).sort((a, b) => a - b);
const routedCoding = coding.filter((r) => r.routed);
const s = score(routedCoding.map((r) => ({ expect: r.expect as string[], picked: r.picked as string[] })));
const result = {
  model,
  cases: rows.length,
  routed_share_coding_pct: pct(routedCoding.length, coding.length),
  false_skips_pct: pct(coding.length - routedCoding.length, coding.length),
  chat_routed_pct: pct(chat.filter((r) => r.routed).length, chat.length),
  first_tool_when_routed_pct: pct(rows.filter((r) => r.first === "mcp__loadout__loadout_route").length, rows.filter((r) => r.routed).length),
  expected_addons_missed: s.fn,
  wrong_addons: s.fp,
  hook_ms_stream: { p50: Math.round(hook[Math.floor(hook.length * 0.5)] ?? 0), p95: Math.round(hook[Math.ceil(hook.length * 0.95) - 1] ?? 0) },
  start_check_ms: startMs,
  scout_usd_per_routed: rows.filter((r) => r.routed).reduce((n, r) => n + r.scoutUsd, 0) / Math.max(1, rows.filter((r) => r.routed).length),
  total_usd: Math.round(spent * 1000) / 1000,
};
console.log(JSON.stringify(result, null, 2));
const dev = await readFile(join(home, "metrics", "dev.jsonl"), "utf8").catch(() => "");
console.log(`dev rows: ${dev.split("\n").filter(Boolean).length}; work folder kept: ${root}`);
await cp(join(home, "metrics"), join(root, "metrics-copy"), { recursive: true }).catch(() => {});
