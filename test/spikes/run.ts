import { existsSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rename, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { realOs, resolvePaths, type Os } from "../../src/platform/paths";
import { runToEnd } from "../../src/platform/spawn";
import { collectFixtures, scrub } from "./harness/fixtures";
import { backupReal, guardAfter, restoreReal, snapshot } from "./harness/guard";
import { capFromEnv } from "./ci";
import { downloadRun, mergeArtifacts, secretHits } from "./harness/merge";
import { aggregate, upsertEntry, type Verdict } from "./harness/ledger";
import { CLAUDE_CODE_PIN, claudeBin, createSandbox, disposeSandbox, live } from "./harness/sandbox";
import { budget } from "./harness/session";
import type { RunOutcome, Spike } from "./harness/spike";

const ROOT = join(import.meta.dir, "..", "..");
const LEDGER = join(ROOT, "evals", "ledger.json");
const RUNS = 3; // D-05
// Unset means 0: no billed session can start (checked in main); merge, restore and imports need no cap.
export const COST_CAP_USD = process.env.COST_CAP_USD === undefined ? 0 : capFromEnv(process.env);

// WR-01: checked after every run, the last one too. A cost that is not a finite number is a harness error, never a free run.
export function addCost(total: number, cost: unknown, run: number, cap = COST_CAP_USD): number {
  if (cost === undefined) return total;
  if (typeof cost !== "number" || !Number.isFinite(cost)) throw new Error(`cost: run ${run} reported cost ${String(cost)}, not a finite number (harness error)`);
  const t = total + cost;
  if (t > cap) throw new Error(`cost: total $${t} after run ${run} is above $${cap}`);
  return t;
}

// CR-01: a left-over that is not a number means the books are broken, so the whole cap counts as spent (ci.ts reads this line across processes).
export const spentUsd = (left: number, cap = COST_CAP_USD): number => (Number.isFinite(left) ? cap - left : cap);

const err = (s: string) => console.error(s);
const rel = (p: string) => relative(ROOT, p).split("\\").join("/");
// The ledger is committed like the fixtures, so its numbers and notes get the same scrub.
const clean = <T>(v: T, reps: [string, string][], ids: string[] = []): T => JSON.parse(scrub(JSON.stringify(v), reps, ids));
// Claude Code's own temp folder (/tmp/claude-<uid>; macOS /private/var/...; Windows under the user's home) lands in payloads; real path first, it contains the other.
const TMP: [string, string][] = [[realpathSync(tmpdir()), "<TMP>"], [tmpdir(), "<TMP>"]];

// D-09: a noClaude spike needs neither token nor pinned binary; version "none" keeps the fixtures tag a valid folder name.
export async function claudeCheck(spike: Pick<Spike, "noClaude">, os: Os): Promise<{ token: string; version: string } | { error: string }> {
  if (spike.noClaude) return { token: "", version: "none" };
  const token = os.env.CLAUDE_CODE_OAUTH_TOKEN;
  if (!token) return { error: "CLAUDE_CODE_OAUTH_TOKEN is not set. Run `claude setup-token`, export the token in this shell, and retry. Nothing was recorded." };
  const bin = claudeBin(os);
  let ver;
  try {
    ver = await runToEnd(bin, ["--version"]);
  } catch {
    return { error: `pinned Claude Code ${CLAUDE_CODE_PIN} not found at ${bin} (D-14); install it there or set LOADOUT_CLAUDE_BIN` };
  }
  const version = ver.stdout.trim().split(/\s+/)[0] ?? "";
  if (version !== CLAUDE_CODE_PIN) return { error: `claude ${version} at ${bin} is not the pinned ${CLAUDE_CODE_PIN} (D-06); install ${CLAUDE_CODE_PIN} or re-plan the pin` };
  return { token, version };
}

// Only a missing file means "unknown spike"; any other import error (a bad dependency, a throw at load) propagates.
export async function loadSpike(file: string, name: string): Promise<Spike | undefined> {
  if (!existsSync(file)) return undefined;
  return (await import(file))[name] as Spike | undefined;
}

export async function main(argv: string[]): Promise<number> {
  if (argv[0] === "--restore") {
    const file = argv[1];
    const yes = argv.includes("--yes");
    if (!file || file === "--yes") {
      err("usage: bun run spike --restore <backup> [--yes]");
      return 2;
    }
    if (yes) console.log("quit every Claude Code session first: they rewrite ~/.claude.json and one of the two writes would be lost");
    let keys: string[];
    try {
      keys = await restoreReal(file, realOs(), console.log, yes); // the only write to the real config; the user runs it
    } catch (e) {
      err(`restore: ${(e as Error).message}`);
      return 1;
    }
    if (!keys.length) console.log("nothing to restore");
    else if (yes) console.log(`restored: ${keys.join(", ")}`);
    else console.log(`dry run, nothing written. Quit every Claude Code session, then write with: bun run spike --restore ${file} --yes`);
    return 0;
  }
  if (argv[0] === "--merge") {
    const runId = argv[1];
    if (!runId || !/^\d+$/.test(runId)) {
      err("usage: bun run spike --merge <run-id>");
      return 2;
    }
    const dir = await mkdtemp(join(tmpdir(), "loadout-merge-"));
    try {
      await downloadRun(runId, dir);
      const lits = await readFile(join(homedir(), ".config", "loadout", "spike-token"), "utf8").then((t) => [t.trim()], () => []);
      const hits = await secretHits(dir, lits);
      if (hits.length) {
        err(`secret found in artifact, nothing merged:\n${hits.join("\n")}`);
        return 1;
      }
      const rows = await mergeArtifacts(dir, LEDGER, ROOT);
      const after = await secretHits(join(ROOT, "evals"), lits);
      if (after.length) {
        err(`secret found in evals/ after merge, do not commit:\n${after.join("\n")}`);
        return 1;
      }
      console.log("spike os result");
      for (const r of rows) console.log(`${r.spike} ${r.os} ${r.result}`);
      return 0;
    } catch (e) {
      err(`merge: ${(e as Error).message}`);
      return 1;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  const e2e = /^E2E-([a-z0-9]+)$/i.exec(argv[0] ?? "")?.[1]?.toLowerCase();
  const id = e2e ? `E2E-${e2e}` : argv[0];
  const known = (await readdir(import.meta.dir))
    .map((f) => /^s(\d+)\.ts$/.exec(f)?.[1])
    .filter((n): n is string => !!n)
    .sort((a, b) => +a - +b)
    .map((n) => `S${n}`);
  if (!id || (!e2e && !known.includes(id))) {
    err(`usage: bun run spike <S#|E2E-name> [--capture] | bun run spike --restore <backup> [--yes] | bun run spike --merge <run-id>  (known: ${known.join(", ")})`);
    return 2;
  }
  const name = e2e ?? id.toLowerCase();
  const file = e2e ? join(import.meta.dir, "..", "e2e", `${e2e}.ts`) : join(import.meta.dir, `${name}.ts`);
  let spike: Spike | undefined;
  try {
    spike = await loadSpike(file, name);
  } catch (e) {
    err(`${rel(file)} failed to load: ${(e as Error).message}`);
    return 1;
  }
  if (!spike || typeof spike.runOnce !== "function") {
    err(`${rel(file)} does not export a spike named ${name}`);
    return 2;
  }
  const os = realOs();
  const pre = await claudeCheck(spike, os);
  if ("error" in pre) {
    err(pre.error);
    return 1;
  }
  if (!spike.noClaude && !(COST_CAP_USD > 0)) {
    err("COST_CAP_USD is not set. Billed runs need an explicit cap, for example COST_CAP_USD=0.66. Nothing was recorded.");
    return 1;
  }
  const { token, version } = pre;
  const capture = argv.includes("--capture") || token === "placeholder";

  // Children run detached, so Ctrl-C reaches only this runner: stop sessions and TUIs (newest first), then drop sandboxes.
  const onSignal = async () => {
    for (const stop of [...live].reverse()) await stop().catch(() => {});
    process.exit(130);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  const prepared = await spike.prepare();
  const st = prepared.numbers.startup as { hookMsP95?: number; mcpInitMsP95?: number } | undefined;
  console.log(st ? `probe ${prepared.probe}; startup p95 hook ${st.hookMsP95}ms, mcp init ${st.mcpInitMsP95}ms` : `probe ${prepared.probe}`);

  const verdicts: Verdict[] = [];
  const outcomes: RunOutcome[] = [];
  const folders: string[] = [];
  const notes: string[] = [];
  const tag = `${process.platform}-${process.arch}-${version}`;
  // Runs land in gitignored staging; the committed fixtures change only after the ledger entry is written.
  const fixId = e2e ? join("e2e", e2e) : id;
  const staging = join(ROOT, "evals", "fixtures", ".staging", fixId, capture ? `${tag}-capture` : tag);
  if (capture) await rm(staging, { recursive: true, force: true });
  const runs = capture ? 1 : RUNS;
  let total = 0;
  budget.usd = COST_CAP_USD; // every session's --max-budget-usd is capped by what is left
  const final = join(ROOT, "evals", "fixtures", fixId, tag);
  for (let run = 1; run <= runs; run++) {
    const backupFile = spike.backupRealConfig ? await backupReal(join(resolvePaths(os).home, "spike-backups")) : undefined;
    const before = await snapshot();
    const sb = await createSandbox();
    const drop = () => disposeSandbox(sb);
    live.add(drop);
    const dest = join(staging, `run${run}`);
    let outcome: RunOutcome | undefined;
    let failure: Error | undefined;
    try {
      outcome = await spike.runOnce({ sb, probe: prepared.probe, token, run });
    } catch (e) {
      failure = e instanceof Error ? e : new Error(String(e));
    } finally {
      // A collect error must neither leak the sandbox nor hide the run's own failure.
      try {
        const reps: [string, string][] = [[token, "<TOKEN>"], [sb.root, "<SANDBOX>"], ...TMP, [os.homedir, "<HOME>"]];
        const { ids } = await collectFixtures(sb.fixtures, dest, reps);
        if (outcome) outcome = clean(outcome, reps, ids);
      } catch (e) {
        failure ??= e instanceof Error ? e : new Error(String(e));
      } finally {
        live.delete(drop);
        await disposeSandbox(sb);
      }
    }
    const trip = await guardAfter(before, backupFile);
    if (trip) {
      err(`guard: real Claude Code config changed during run ${run}\n${trip}\nstopping, nothing recorded`);
      if (outcome) console.log(`unrecorded outcome: ${JSON.stringify(outcome)}`); // already paid for
      return 1;
    }
    if (capture) {
      const where = `fixtures in ${rel(dest)}`;
      if (outcome && !failure) {
        console.log(`${JSON.stringify(outcome)}\n${where}`);
        return 0;
      }
      const msg = failure?.message ?? "no outcome";
      if (/^harness: (session|no result)/.test(msg)) {
        err(`capture: ${msg}; ${where}`);
        return 1;
      }
      err(`capture: judge error (fixtures kept): ${msg}\n${where}`);
      return 0;
    }
    if (failure || !outcome) {
      err(`run ${run}: ${failure?.message}; fixtures in ${rel(dest)}; nothing recorded`);
      return 1;
    }
    const cost = outcome.numbers.costUsd;
    console.log(`run ${run}/${runs}: ${outcome.verdict}${outcome.notes.length ? " " + outcome.notes.join("; ") : ""}${cost !== undefined ? ` cost $${cost}` : ""}`);
    verdicts.push(outcome.verdict);
    outcomes.push(outcome);
    folders.push(rel(join(final, `run${run}`)));
    notes.push(...outcome.notes.map((n) => `run${run}: ${n}`));
    try {
      total = addCost(total, cost, run);
    } catch (e) {
      err(`${(e as Error).message}; stopping, nothing recorded; fixtures in ${rel(staging)}`);
      return 1;
    }
  }

  const extra = spike.summarize?.(outcomes) ?? {};
  const result = extra.result ?? aggregate(verdicts);
  const { recovered } = await upsertEntry(LEDGER, {
    spike: id,
    os: process.platform,
    arch: process.arch,
    claudeCode: version,
    bun: Bun.version,
    date: new Date().toISOString().slice(0, 10),
    result,
    runs: verdicts,
    numbers: clean({ ...prepared.numbers, ...(extra.numbers ?? {}), perRun: outcomes.map((o) => o.numbers) }, [[token, "<TOKEN>"], ...TMP, [os.homedir, "<HOME>"]]),
    fixtures: folders,
    fallback: result === "go" ? null : (spike.fallback ?? null),
    notes,
    ...(spike.osIndependent ? { osIndependent: spike.osIndependent } : {}),
  });
  // Swap, never delete first: a failed rename (Windows EPERM from AV or indexer handles) must leave the old fixtures in place.
  const old = `${final}.old`;
  await rm(old, { recursive: true, force: true });
  await mkdir(dirname(final), { recursive: true });
  try {
    await rename(final, old);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; // first recording: nothing to keep
  }
  try {
    await rename(staging, final);
  } catch (e) {
    await rename(old, final).catch(() => {});
    err(`could not move ${rel(staging)} to ${rel(final)}: ${(e as Error).message}; the old fixtures are back in place but the ledger entry is new; move the folder by hand`);
    return 1;
  }
  await rm(old, { recursive: true, force: true });
  if (recovered) console.log("ledger was restored from .bak (LO-502)");
  console.log(`${id} ${process.platform}-${process.arch} claude ${version}: ${result} (${verdicts.join(",")})`);
  if (id === "S11" && result !== "go")
    console.log(`S11 is ${result}. Stop: build no fallback. Ask the user whether to revise D19 (ROADMAP D19 gate).`);
  return 0;
}

if (import.meta.main) {
  const code = await main(process.argv.slice(2));
  console.log(`spike-cost-usd ${spentUsd(budget.usd)}`);
  process.exit(code);
}
