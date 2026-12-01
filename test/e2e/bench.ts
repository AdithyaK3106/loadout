import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { compile, DIST, hostTarget, LOADOUT_ENTRY, outName } from "../../scripts/build";
import { realOs } from "../../src/platform/paths";
import { runToEnd } from "../../src/platform/spawn";
import { claudeBin, gitProject, sandboxEnv, seedOnboarding } from "../spikes/harness/sandbox";
import type { RunOutcome, Spike } from "../spikes/harness/spike";
import { session } from "./slice1";

// A small, honest cost comparison: the same prompts, the same main model, with and without loadout. One run per cell, so treat it as a
// signal and not a measurement; the numbers are written to evals/bench.json with what they mean.
const ROOT = join(import.meta.dir, "..", "..");
export const MODEL = process.env.BENCH_MODEL ?? "sonnet";
const UTILS = 'import re\n\n\ndef slugify(text: str) -> str:\n    """Lowercase text and join its words with hyphens."""\n    return re.sub(r"[^a-z0-9]+", "-", text.lower())\n';

// BENCH_PROXY_URL points Claude Code at the OpenAI translator (scripts/oai-proxy.ts); the three tiers are then three free models and
// the dollar figures Claude Code prints are Anthropic list prices for names it recognises, which mean nothing: only tokens are compared.
const PROXY = process.env.BENCH_PROXY_URL;
const proxyEnv = PROXY ? { ANTHROPIC_BASE_URL: PROXY, ANTHROPIC_AUTH_TOKEN: "dummy" } : undefined;

export interface Task { id: string; prompt: string; check: string }
export const TASKS: Task[] = [
  { id: "reverse-words", prompt: "Do this in two phases. Phase 1 (code): add a function reverse_words(text) to utils.py that returns the words of text in reverse order, joined by single spaces. Phase 2 (tests): add pytest tests for it in test_utils.py.", check: "import utils; assert utils.reverse_words('a b  c')=='c b a'; assert utils.reverse_words('')==''; import os; assert os.path.exists('test_utils.py')" },
  { id: "two-helpers", prompt: "Do this in two phases. Phase 1 (code): add word_count(text) (number of words) and is_palindrome(text) (ignore case and anything that is not a letter or digit) to utils.py. Phase 2 (tests): add pytest tests for both in test_utils.py.", check: "import utils; assert utils.word_count('a b  c')==3; assert utils.is_palindrome('A man, a plan, a canal: Panama'); assert not utils.is_palindrome('abc'); import os; assert os.path.exists('test_utils.py')" },
  { id: "fix-slugify", prompt: "slugify in utils.py leaves a hyphen at the end for input like 'Hello World!'. Fix it, then add a regression test in test_utils.py.", check: "import utils; assert utils.slugify('Hello World!')=='hello-world'; assert utils.slugify('  A  b ')=='a-b'; import os; assert os.path.exists('test_utils.py')" },
  { id: "textstats", prompt: "Do this in three phases. Phase 1 (code): create textstats.py with top_words(text, n) (the n most common words, lowercase, ties broken alphabetically, as a list of (word, count)), reading_minutes(text) (words divided by 200, rounded up, at least 1 for non-empty text) and a command line: python3 textstats.py <file> prints the three most common words and the reading time. Phase 2 (tests): write pytest tests in test_textstats.py. Phase 3 (report): write REPORT.md with the sections Summary, What was built, Tests and Known issues.", check: "import textstats as t; assert t.top_words('b a b A c', 2)==[('a',2),('b',2)]; assert t.reading_minutes('word '*401)==3; import os; assert os.path.exists('test_textstats.py'); r=open('REPORT.md').read(); assert 'Known issues' in r" },
  { id: "inventory", prompt: "Build a small command line inventory tracker in three phases. Phase 1 (code): create inventory.py storing items in a JSON file (a missing file is an empty inventory) with add_item(path, name, qty, price) (adds qty to the item, creating it, and sets its price), remove_item(path, name, qty) (takes qty away; the item disappears at 0), list_items(path) (a list of (name, qty, price) tuples sorted by name), report(path) (a dict with items: number of distinct items, units: total quantity, value: total of qty*price rounded to 2 places) and export_csv(path, csv_path) (header name,qty,price, one row per item sorted by name). Validate input: raise ValueError for an empty name, a qty that is not a positive integer, a negative price, removing an unknown item or more than is in stock. Add a command line: python3 inventory.py <file> add|remove|list|report|export with the matching arguments. Phase 2 (tests): write pytest tests in test_inventory.py covering every function, the validation errors and the command line. Phase 3 (report): write REPORT.md with the sections Summary, Design, Tests and Known issues.", check: "import inventory as inv, tempfile, os, csv\nd=tempfile.mkdtemp(); p=os.path.join(d,'inv.json')\ninv.add_item(p,'widget',5,2.5); inv.add_item(p,'bolt',10,0.1); inv.add_item(p,'widget',1,2.5)\nassert [tuple(x) for x in inv.list_items(p)]==[('bolt',10,0.1),('widget',6,2.5)]\ninv.remove_item(p,'bolt',4); r=inv.report(p); assert r['items']==2 and r['units']==12 and abs(r['value']-15.6)<1e-6, r\nfor bad in [lambda: inv.add_item(p,'',1,1), lambda: inv.add_item(p,'x',0,1), lambda: inv.add_item(p,'x',1,-1), lambda: inv.remove_item(p,'nope',1), lambda: inv.remove_item(p,'bolt',99)]:\n  try: bad(); raise AssertionError('no ValueError')\n  except ValueError: pass\ninv.remove_item(p,'bolt',6); assert [x[0] for x in inv.list_items(p)]==['widget']\nc=os.path.join(d,'o.csv'); inv.export_csv(p,c); rows=list(csv.reader(open(c))); assert rows[0]==['name','qty','price'] and rows[1][0]=='widget' and int(rows[1][1])==6 and len(rows)==2\nassert os.path.exists('test_inventory.py'); t=open('REPORT.md').read(); assert all(s in t for s in ['Summary','Design','Tests','Known issues'])" },
  // A larger task (DOGFOOD #68): several modules, so a single thread's context grows over many turns, the case phases are meant for.
  { id: "bookshelf", prompt: "Build a small library-loans package in three phases. Phase 1 (code): create the package bookshelf/ with models.py (dataclasses Book(isbn, title, author, year, copies) and Loan(isbn, member, due) where due is a 'YYYY-MM-DD' string), store.py with class Store(path) backed by sqlite3 with add_book(book) (raise ValueError if the isbn already exists, the isbn is not 10 or 13 digits, copies < 1 or year outside 1450..2100), get_book(isbn) (a Book or None), search(text) (books whose title or author contains text, ignoring case, sorted by title), lend(isbn, member, due) (ValueError for an unknown isbn or no copy available), return_book(isbn, member) (ValueError if there is no such loan), available(isbn) (copies minus loans) and overdue(today) (a list of (isbn, member, due) tuples with due before today, sorted by due then isbn), report.py with summary(store) (a dict with books: distinct books, copies: total copies, on_loan: open loans, authors: distinct authors) and to_markdown(store) (a table with the header '| ISBN | Title | Author | Year | Available |', one row per book sorted by title), and a command line python3 -m bookshelf <db> add|search|lend|return|overdue|summary. Phase 2 (tests): write pytest tests in tests/ (including tests/test_store.py) covering every function, every ValueError and the command line. Phase 3 (report): write REPORT.md with the sections Summary, Design, Tests and Known issues.", check: "import os, tempfile\nfrom bookshelf.models import Book\nfrom bookshelf.store import Store\nfrom bookshelf import report\nd=tempfile.mkdtemp(); s=Store(os.path.join(d,'b.db'))\ns.add_book(Book('9780000000001','Zebra Tales','Ann Lee',2001,2)); s.add_book(Book('0000000002','Apple Pie','Bob Ray',1999,1))\nfor bad in [lambda: s.add_book(Book('9780000000001','x','y',2000,1)), lambda: s.add_book(Book('123','x','y',2000,1)), lambda: s.add_book(Book('9780000000009','x','y',2000,0)), lambda: s.add_book(Book('9780000000008','x','y',1300,1))]:\n  try: bad(); raise AssertionError('no ValueError')\n  except ValueError: pass\nassert [b.title for b in s.search('A')]==['Apple Pie','Zebra Tales']\ns.lend('9780000000001','m1','2026-01-05'); s.lend('0000000002','m2','2026-01-03'); assert s.available('9780000000001')==1\ntry: s.lend('0000000002','m3','2026-02-01'); raise AssertionError('lent a missing copy')\nexcept ValueError: pass\nassert [tuple(x) for x in s.overdue('2026-01-10')]==[('0000000002','m2','2026-01-03'),('9780000000001','m1','2026-01-05')]\nassert report.summary(s)=={'books':2,'copies':3,'on_loan':2,'authors':2}\ns.return_book('0000000002','m2'); assert s.available('0000000002')==1\ntry: s.return_book('0000000002','m2'); raise AssertionError('returned twice')\nexcept ValueError: pass\nmd=report.to_markdown(s); assert '| ISBN | Title | Author | Year | Available |' in md and md.index('Apple Pie')<md.index('Zebra Tales')\nassert s.get_book('nope') is None and os.path.exists('tests/test_store.py'); t=open('REPORT.md').read(); assert all(x in t for x in ['Summary','Design','Tests','Known issues'])" },
];

interface Cell { task: string; condition: "baseline" | "loadout"; costUsd: number; ms: number; turns: number; models: Record<string, { input: number; output: number; cacheRead: number; cacheCreation: number; costUsd: number }>; passed: boolean }

function cellOf(events: Record<string, unknown>[]): Pick<Cell, "costUsd" | "ms" | "turns" | "models"> {
  // A session has one result per turn: the background scout's completion notice starts another, so time and turns are summed over all of them;
  // cost and per-model usage in the last one are already totals for the session.
  const all = events.filter((e) => e.type === "result") as { total_cost_usd?: number; duration_ms?: number; num_turns?: number; modelUsage?: Record<string, Record<string, number>> }[];
  const r = all.at(-1);
  const models: Cell["models"] = {};
  for (const [m, u] of Object.entries(r?.modelUsage ?? {})) models[m] = { input: u.inputTokens ?? 0, output: u.outputTokens ?? 0, cacheRead: u.cacheReadInputTokens ?? 0, cacheCreation: u.cacheCreationInputTokens ?? 0, costUsd: u.costUSD ?? 0 };
  return { costUsd: r?.total_cost_usd ?? 0, ms: all.reduce((t, x) => t + (x.duration_ms ?? 0), 0), turns: all.reduce((t, x) => t + (x.num_turns ?? 0), 0), models };
}

// Sum of cost_usd over the gateway's inline scout events in this loadout home.
async function scoutUsd(home: string): Promise<number> {
  let total = 0;
  for (const day of await readdir(join(home, "events")).catch(() => [] as string[]))
    for (const f of await readdir(join(home, "events", day)).catch(() => [] as string[]))
      for (const line of (await readFile(join(home, "events", day, f), "utf8").catch(() => "")).split("\n"))
        if (line.includes('"kind":"scout"')) total += (JSON.parse(line) as { data?: { cost_usd?: number } }).data?.cost_usd ?? 0;
  return total;
}

export function summarize(cells: Cell[]) {
  const by = (c: Cell["condition"]) => cells.filter((x) => x.condition === c);
  const sum = (xs: Cell[], f: (c: Cell) => number) => xs.reduce((t, c) => t + f(c), 0);
  const tok = (c: Cell, pick: (m: Cell["models"][string]) => number, only?: string) => Object.entries(c.models).filter(([m]) => !only || m.includes(only)).reduce((t, [, m]) => t + pick(m), 0);
  const row = (c: Cell["condition"]) => {
    const xs = by(c);
    return { cost: sum(xs, (x) => x.costUsd), output: sum(xs, (x) => tok(x, (m) => m.output)), main_model_output: sum(xs, (x) => tok(x, (m) => m.output, MODEL)), seconds: sum(xs, (x) => x.ms) / 1000, passed: xs.filter((x) => x.passed).length, of: xs.length };
  };
  return { baseline: row("baseline"), loadout: row("loadout") };
}

export const bench: Spike = {
  id: "E2E-bench",
  async prepare() {
    await mkdir(DIST, { recursive: true });
    const out = join(DIST, outName("loadout", hostTarget()));
    await compile(LOADOUT_ENTRY, out);
    return { probe: out, numbers: {} };
  },
  async runOnce({ sb, probe, token }): Promise<RunOutcome> {
    const only = (process.env.BENCH_TASKS ?? "").split(",").filter(Boolean);
    const tasks = TASKS.filter((t) => !only.length || only.includes(t.id));
    const os = realOs();
    const home = join(sb.home, "loadout");
    const env = { ...sandboxEnv(sb, os.platform), LOADOUT_HOME: home, CLAUDE_CONFIG_DIR: sb.cfg, LOADOUT_CLAUDE_BIN: claudeBin(os), LOADOUT_ASSETS: "", LOADOUT_REGISTRY_DIR: "", LOADOUT_LEXICON_FILE: "" };
    // Nobody answers the plan checkpoint in a one-shot benchmark session.
    await mkdir(home, { recursive: true });
    // routing.default stays raw (the default since DOGFOOD #57): loadout cells send `/load <task>`, as a user does.
    await writeFile(join(home, "config.yaml"), "headless:\n  checkpoint: auto_approve\n");
    await writeFile(join(sb.project, "utils.py"), UTILS);
    await gitProject(sb);
    await seedOnboarding(sb);
    const cells: Cell[] = [];
    const save = (extra: object = {}) => writeFile(join(ROOT, "evals", "bench.json"), `${JSON.stringify({ date: new Date().toISOString().slice(0, 10), model: MODEL, note: PROXY ? "free models behind a translator, one run per cell; tokens by tier are what counts, the dollar figures are not real" : "one run per cell; the scout and phase subagents are included in the loadout totals", summary: summarize(cells), cells, ...extra }, null, 1)}\n`);
    // Back to the starting state between cells: only the files these tasks create or touch, named one by one inside the sandbox project.
    const reset = async () => {
      for (const f of ["test_utils.py", "test_textstats.py", "textstats.py", "inventory.py", "test_inventory.py", "inventory.json", "inventory.csv", "REPORT.md", "__pycache__", ".pytest_cache", ".loadout", "bookshelf", "tests"]) await rm(join(sb.project, f), { recursive: true, force: true });
      await writeFile(join(sb.project, "utils.py"), UTILS);
    };
    const runCell = async (condition: Cell["condition"], t: Task) => {
      await reset();
      const before = await scoutUsd(home);
      const a = await session(sb, token, `${condition}-${t.id}`, [condition === "loadout" ? `/load ${t.prompt}` : t.prompt], PROXY ? 1000 : 0.6, MODEL, PROXY ? { env: proxyEnv, timeoutMs: 1_500_000 } : { timeoutMs: 600_000 });
      const chk = await runToEnd("python3", ["-c", t.check], { os: { ...os, cwd: sb.project }, env: sandboxEnv(sb, os.platform) });
      const c = cellOf(a.ev.events);
      // The in-hook scout (DOGFOOD #62) runs in the gateway, outside the session's own usage: its cost comes from loadout's events.
      const scout = (await scoutUsd(home)) - before;
      if (scout > 0) c.models["inline-scout (haiku)"] = { input: 0, output: 0, cacheRead: 0, cacheCreation: 0, costUsd: scout };
      cells.push({ task: t.id, condition, ...c, costUsd: c.costUsd + scout, passed: chk.code === 0 });
      await save({ partial: true }); // a later failure must not lose what was already paid for
    };
    for (const t of tasks) await runCell("baseline", t);
    for (const args of [["install"], ["library", "sync"], ["registry", "build"]]) {
      const r = await runToEnd(probe, args, { os: { ...os, cwd: sb.project, env }, env });
      if (r.code !== 0) return { verdict: "no-go", notes: [`${args.join(" ")} failed: ${(r.stderr || r.stdout).slice(0, 200)}`], numbers: { cells } };
    }
    await seedOnboarding(sb);
    {
      // The gateway's own `claude -p` (the in-hook scout, DOGFOOD #62; the semantic gate) needs a login, and Claude Code does not pass
      // CLAUDE_CODE_OAUTH_TOKEN on to MCP servers: hand it over in the registration, as slice 30 does (the sandbox config is deleted after).
      const claude = (args: string[]) => runToEnd(claudeBin(os), args, { os: { ...os, cwd: sb.project }, env: sandboxEnv(sb, os.platform) });
      await claude(["mcp", "remove", "loadout", "--scope", "user"]);
      const add = await claude(["mcp", "add-json", "--scope", "user", "loadout", JSON.stringify({ type: "stdio", command: probe, args: ["gateway"], env: { LOADOUT_HOME: home, CLAUDE_CONFIG_DIR: sb.cfg, LOADOUT_CLAUDE_BIN: claudeBin(os), ...(proxyEnv ?? { CLAUDE_CODE_OAUTH_TOKEN: token }) } })]);
      if (add.code !== 0) return { verdict: "no-go", notes: [`could not re-register the gateway: ${add.stderr.slice(0, 200)}`], numbers: { cells } };
    }
    for (const t of tasks) await runCell("loadout", t);
    const sum = summarize(cells);
    await save();
    return { verdict: "go", notes: [`baseline $${sum.baseline.cost.toFixed(2)} (${sum.baseline.passed}/${sum.baseline.of} passed), loadout $${sum.loadout.cost.toFixed(2)} (${sum.loadout.passed}/${sum.loadout.of} passed)`], numbers: { ...sum, cells: cells.length } };
  },
};
