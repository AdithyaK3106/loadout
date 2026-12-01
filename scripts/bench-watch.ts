// A live view of a running benchmark (E2E-bench). Read-only: it only looks at files and processes.
//   bun scripts/bench-watch.ts [--once] [--log /tmp/bench-proxy1.log]
// Shows the cells finished so far, the loadout run now in progress (phases, models, tokens), the latest gateway events,
// the Claude Code session that is running, and how many connections the translator has open.
import { readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const ROOT = join(import.meta.dir, "..");
const once = process.argv.includes("--once");
const logFile = process.argv.includes("--log") ? process.argv[process.argv.indexOf("--log") + 1]! : "/tmp/bench-proxy1.log";
const sh = (cmd: string) => spawnSync("sh", ["-c", cmd], { encoding: "utf8" }).stdout.trim();
const j = async (f: string): Promise<any> => JSON.parse(await readFile(f, "utf8").catch(() => "null"));
const secs = (ms: number) => `${Math.round(ms / 1000)}s`;
const cut = (s: unknown, n: number) => String(s ?? "").replace(/\s+/g, " ").slice(0, n);

async function newest(glob: string): Promise<string | undefined> {
  const dirs = sh(`ls -dt ${glob} 2>/dev/null`).split("\n").filter(Boolean);
  return dirs[0];
}

async function frame(): Promise<string> {
  const L: string[] = [];
  const sandbox = await newest("/tmp/loadout-spike-*");
  L.push(`benchmark watch ${new Date().toLocaleTimeString()}   sandbox: ${sandbox ?? "none found"}`);
  L.push("");
  const run = sh("ps -eo etimes,args | grep -- '-p --input-format stream-json' | grep -v grep | head -1");
  L.push(run ? `claude session running for ${secs(Number(run.split(/\s+/)[0]) * 1000)}` : "no Claude Code session running right now (between cells, or finished)");
  L.push(`translator connections open: ${sh("ss -tn 2>/dev/null | grep -c ':31777'") || 0}`);
  L.push("");
  const bench = await j(join(ROOT, "evals", "bench.json"));
  L.push("cells finished (evals/bench.json):");
  if (bench?.cells?.length) for (const c of bench.cells) L.push(`  ${c.condition.padEnd(8)} ${c.task.padEnd(14)} ${c.passed ? "passed" : "FAILED"}  ${secs(c.ms).padStart(5)}  output tokens ${Object.entries(c.models as Record<string, any>).map(([m, v]) => `${m.replace("claude-", "").replace(/-\d.*/, "")} ${v.output}`).join(", ")}`);
  else L.push("  none yet");
  if (sandbox) {
    const runs = join(sandbox, "project", ".loadout", "runs");
    const ids = (await readdir(runs).catch(() => [] as string[])).sort();
    const last = ids.at(-1);
    const r = last ? await j(join(runs, last, "run.json")) : null;
    L.push("");
    if (r) {
      L.push(`loadout run ${r.run_id}: ${r.status}, tier ${r.tier}, profile ${r.profile ?? "-"}, fix rounds ${r.fix_loop?.round ?? 0}`);
      for (const p of r.phases) L.push(`  ${p.key.padEnd(6)} ${p.kind.padEnd(12)} ${String(p.launch_model ?? p.model).padEnd(7)} ${p.status.padEnd(11)} tries ${p.attempts}  tokens ${p.usage?.total ?? "-"}${p.missing?.length ? `  missing: ${cut(p.missing[0], 60)}` : ""}`);
    } else L.push("no loadout run in this sandbox yet (the baseline cell comes first, or the plan was small)");
    const evRoot = join(sandbox, "home", "loadout", "events");
    const files: string[] = [];
    for (const d of await readdir(evRoot).catch(() => [] as string[])) for (const f of await readdir(join(evRoot, d)).catch(() => [] as string[])) files.push(join(evRoot, d, f));
    const times = await Promise.all(files.map(async (f) => [f, (await stat(f)).mtimeMs] as const));
    const recent = times.sort((a, b) => b[1] - a[1])[0]?.[0];
    L.push("");
    L.push("latest gateway events:");
    if (recent) {
      const lines = (await readFile(recent, "utf8")).trim().split("\n").slice(-8);
      for (const l of lines) {
        try {
          const e = JSON.parse(l);
          L.push(`  ${String(e.ts).slice(11, 19)} ${String(e.kind).padEnd(9)} ${cut(Object.entries(e.data).map(([k, v]) => `${k}=${typeof v === "object" ? JSON.stringify(v) : v}`).join(" "), 100)}`);
        } catch {}
      }
    } else L.push("  none yet");
  }
  L.push("");
  L.push("translator, latest requests (/tmp/oai-proxy.log):");
  for (const l of (await readFile("/tmp/oai-proxy.log", "utf8").catch(() => "")).trim().split("\n").slice(-6)) L.push(`  ${cut(l, 130)}`);
  L.push("");
  L.push(`log (${logFile}):`);
  for (const l of (await readFile(logFile, "utf8").catch(() => "")).trim().split("\n").slice(-4)) L.push(`  ${cut(l, 130)}`);
  return L.join("\n");
}

if (once) console.log(await frame());
else {
  for (;;) {
    const f = await frame();
    process.stdout.write(`\x1b[2J\x1b[H${f}\n\n(ctrl+c to stop; refreshes every 3 s)\n`);
    await Bun.sleep(3000);
  }
}
