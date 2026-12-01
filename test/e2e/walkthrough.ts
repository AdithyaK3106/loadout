import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { compile, DIST, hostTarget, LOADOUT_ENTRY, outName } from "../../scripts/build";
import { realOs } from "../../src/platform/paths";
import { runToEnd } from "../../src/platform/spawn";
import { claudeBin, gitProject, type Sandbox, sandboxEnv, seedOnboarding } from "../spikes/harness/sandbox";
import type { RunOutcome, Spike } from "../spikes/harness/spike";
import { session } from "./slice1";

// PRD §8.4: the S4 prompt end to end on a real install, one sample project per run (WALK=python|web|docs).
// Run: LOADOUT_CLAUDE_PIN=<version> CLAUDE_CODE_OAUTH_TOKEN=... COST_CAP_USD=1.5 bun run spike E2E-walkthrough --capture
export interface Sample { files: Record<string, string>; task: string; check: [string, string[]] }

export const SAMPLES: Record<string, Sample> = {
  python: {
    files: { "textutil.py": 'def slugify(text: str) -> str:\n    return "-".join(text.lower().split())\n' },
    task: "Plan the architecture, write the code, write tests, find bugs and write a report: a module ratelimit.py with a class TokenBucket(capacity, refill_per_second, clock=time.monotonic) whose allow(n=1) returns True and takes n tokens when they are available, else False; tokens refill over time up to capacity; capacity, refill_per_second and n must be positive (ValueError). Tests in test_ratelimit.py. The report goes in REPORT.md.",
    check: ["python3", ["-c", "from ratelimit import TokenBucket as B\nt=[0.0]\nb=B(2,1,clock=lambda:t[0])\nassert b.allow() and b.allow() and not b.allow()\nt[0]=1.0\nassert b.allow() and not b.allow()\nt[0]=100.0\nassert b.allow(2) and not b.allow()\nfor bad in (lambda: B(0,1), lambda: B(1,0), lambda: b.allow(0)):\n  try: bad(); raise AssertionError('no ValueError')\n  except ValueError: pass\nimport os; assert os.path.exists('test_ratelimit.py') and os.path.exists('REPORT.md')"]],
  },
  web: {
    files: { "package.json": '{ "name": "todo-api", "type": "module", "scripts": { "test": "node --test" } }\n', "server.js": 'import { createServer } from "node:http";\n\nexport const app = () => createServer((req, res) => {\n  res.writeHead(404).end();\n});\n' },
    task: "Plan the architecture, write the code, write tests, find bugs and write a report: a todo REST API in server.js with no dependencies. Keep the export app() returning an unstarted node:http server. GET /todos returns the list as JSON; POST /todos with {\"title\": string} returns 201 and {id, title, done:false}; an empty or missing title or bad JSON returns 400; DELETE /todos/:id returns 204, or 404 for an unknown id. Tests in server.test.js (node --test). The report goes in REPORT.md.",
    check: ["node", ["--input-type=module", "-e", "import assert from 'node:assert'; import { existsSync } from 'node:fs'; const { app } = await import(process.cwd() + '/server.js'); const s = app().listen(0); const u = `http://127.0.0.1:${s.address().port}/todos`; const post = (b) => fetch(u, { method: 'POST', body: b }); const c = await post(JSON.stringify({ title: 'a' })); assert.equal(c.status, 201); const t = await c.json(); assert.equal(t.done, false); assert.equal((await (await fetch(u)).json()).length, 1); assert.equal((await post('{')).status, 400); assert.equal((await post('{\"title\":\"\"}')).status, 400); assert.equal((await post('null')).status, 400); assert.equal((await fetch(`${u}/${t.id}`, { method: 'DELETE' })).status, 204); assert.equal((await fetch(`${u}/${t.id}`, { method: 'DELETE' })).status, 404); assert.ok(existsSync('server.test.js') && existsSync('REPORT.md')); s.close();"]],
  },
  docs: {
    files: { "docs/index.md": "# tally\n\nA command line counter.\n", "tally.py": 'import sys\n\n"""tally <file> [--words|--lines]: print the number of words (default) or lines."""\n\ndata = open(sys.argv[1]).read()\nprint(len(data.splitlines()) if "--lines" in sys.argv else len(data.split()))\n' },
    task: "Plan the structure, write the docs, check them, find mistakes and write a report: user documentation for tally.py. docs/index.md links to docs/install.md and docs/usage.md; usage.md documents every option with an example. Do not change tally.py. The report goes in REPORT.md.",
    check: ["python3", ["-c", "import os,re\ni=open('docs/index.md').read(); u=open('docs/usage.md').read(); assert os.path.exists('docs/install.md') and os.path.exists('REPORT.md')\nassert 'install.md' in i and 'usage.md' in i and '--lines' in u and '--words' in u\nfor f in ('index.md','install.md','usage.md'):\n  for l in re.findall(r'\\]\\(([^)#]+)', open('docs/'+f).read()):\n    assert l.startswith('http') or os.path.exists(os.path.join('docs',l)), l"]],
  },
};

type Rec = Record<string, any>;

async function jsonl(dir: string): Promise<Rec[]> {
  const out: Rec[] = [];
  for (const f of await readdir(dir, { recursive: true }).catch(() => [] as string[]))
    if (f.endsWith(".jsonl")) for (const l of (await readFile(join(dir, f), "utf8")).split("\n")) if (l) out.push(JSON.parse(l));
  return out;
}

async function readRun(project: string): Promise<Rec | null> {
  const dir = join(project, ".loadout", "runs");
  for (const id of await readdir(dir).catch(() => [] as string[])) {
    try {
      return JSON.parse(await readFile(join(dir, id, "run.json"), "utf8"));
    } catch {}
  }
  return null;
}

export const walkthrough: Spike = {
  id: "E2E-walkthrough",
  async prepare() {
    await mkdir(DIST, { recursive: true });
    const out = join(DIST, outName("loadout", hostTarget()));
    await compile(LOADOUT_ENTRY, out);
    return { probe: out, numbers: {} };
  },
  async runOnce({ sb, probe, token }): Promise<RunOutcome> {
    const name = process.env.WALK ?? "python";
    const sample = SAMPLES[name];
    if (!sample) throw new Error(`harness: WALK must be one of ${Object.keys(SAMPLES).join(", ")}`);
    return walk(sb, probe, token, name, sample);
  },
};

export async function walk(sb: Sandbox, probe: string, token: string, name: string, sample: Sample, flags = "+split", seen?: (events: Rec[], run: Rec | null) => Rec): Promise<RunOutcome> {
    const os = realOs();
    const home = join(sb.home, "loadout");
    const env = { ...sandboxEnv(sb, os.platform), LOADOUT_HOME: home, CLAUDE_CONFIG_DIR: sb.cfg, LOADOUT_CLAUDE_BIN: claudeBin(os), LOADOUT_ASSETS: "", LOADOUT_REGISTRY_DIR: "", LOADOUT_LEXICON_FILE: "" };
    await mkdir(home, { recursive: true });
    for (const [f, text] of Object.entries(sample.files)) {
      await mkdir(join(sb.project, f, ".."), { recursive: true });
      await writeFile(join(sb.project, f), text);
    }
    await gitProject(sb);
    for (const args of [["install"], ["library", "sync"], ["registry", "build"]]) {
      const r = await runToEnd(probe, args, { os: { ...os, cwd: sb.project, env }, env });
      if (r.code !== 0) throw new Error(`harness: ${args.join(" ")} failed: ${(r.stderr || r.stdout).slice(0, 200)}`);
    }
    await seedOnboarding(sb);
    // The gateway's own `claude -p` needs a login, and Claude Code does not pass the token on to MCP servers (DOGFOOD #67).
    const claude = (args: string[]) => runToEnd(claudeBin(os), args, { os: { ...os, cwd: sb.project }, env: sandboxEnv(sb, os.platform) });
    await claude(["mcp", "remove", "loadout", "--scope", "user"]);
    const add = await claude(["mcp", "add-json", "--scope", "user", "loadout", JSON.stringify({ type: "stdio", command: probe, args: ["gateway"], env: { LOADOUT_HOME: home, CLAUDE_CONFIG_DIR: sb.cfg, LOADOUT_CLAUDE_BIN: claudeBin(os), CLAUDE_CODE_OAUTH_TOKEN: token } })]);
    if (add.code !== 0) throw new Error(`harness: mcp add failed: ${add.stderr.slice(0, 200)}`);

    // The checkpoint is answered as a user would: headless runs stop there, then "Approve" is the next prompt.
    const a = await session(sb, token, name, [`/load ${sample.task} ${flags}`, "Approve", "continue", "continue"], 1.4, process.env.WALK_MODEL ?? "opus", { timeoutMs: 1_500_000 });
    const run = await readRun(sb.project);
    const events = await jsonl(join(home, "events"));
    const chk = await runToEnd(sample.check[0], sample.check[1], { os: { ...os, cwd: sb.project }, env: sandboxEnv(sb, os.platform) });
    const notes: string[] = [];
    if (!run) notes.push("no run.json was written");
    else if (run.status !== "completed") notes.push(`run ended ${run.status}: ${run.phases.map((p: Rec) => `${p.kind}=${p.status}`).join(" ")}`);
    if (chk.code !== 0) notes.push(`project check failed: ${(chk.stderr || chk.stdout).trim().split("\n").slice(-2).join(" ")}`);
    return {
      verdict: notes.length ? "no-go" : "go",
      notes,
      numbers: {
        sample: name,
        tier: run?.tier,
        profile: run?.profile,
        phases: run?.phases.map((p: Rec) => `${p.kind}:${p.model}:${p.status}`),
        guard: events.filter((e) => e.kind === "guard").map((e) => `${e.data.tool ?? ""} ${e.data.reason}`),
        errors: events.filter((e) => e.kind === "error" || e.kind === "gate").map((e) => JSON.stringify(e.data).slice(0, 200)),
        tokens: a.ev.events.filter((e: Rec) => e.type === "result").at(-1)?.modelUsage,
        costUsd: a.cost,
        ...seen?.(a.ev.events, run),
      },
    };
}
