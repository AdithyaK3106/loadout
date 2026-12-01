import { cp, mkdir, readdir, stat, readFile, rename, rm } from "node:fs/promises";
import { join, relative } from "node:path";
import { runToEnd } from "../../../src/platform/spawn";
import { readLedger, upsertEntry } from "./ledger";

type Run = typeof runToEnd;
const FIX = "evals/fixtures/";

// T-07-07: digits only, args array, no shell.
export async function downloadRun(runId: string, dest: string, run: Run = runToEnd): Promise<void> {
  if (!/^\d+$/.test(runId)) throw new Error(`invalid run id: ${runId}`);
  const r = await run("gh", ["run", "download", runId, "-D", dest]);
  if (r.code !== 0) throw new Error(`gh run download failed: ${r.stderr.trim()}`);
}

async function walk(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const d of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, d.name);
    if (d.isDirectory()) out.push(...(await walk(p)));
    else out.push(p);
  }
  return out;
}

// T-07-04: returns paths only, never the matched value.
export async function secretHits(dir: string, literals: string[]): Promise<string[]> {
  const lits = literals.filter((l) => l.length >= 8);
  const hits: string[] = [];
  for (const f of await walk(dir)) {
    const text = (await readFile(f)).toString("latin1");
    if (text.includes("sk-ant-") || lits.some((l) => text.includes(l))) hits.push(relative(dir, f).replaceAll("\\", "/"));
  }
  return hits;
}

// WR-01: exactly the shape run.ts writes, and the tag must belong to the entry's OS. Never the fixtures root, never another OS's folder.
const OK = /^evals\/fixtures\/S\d+\/([A-Za-z0-9._-]+)\/run\d+$/;
const badFixture = (p: string, os: string) => {
  const tag = OK.exec(p)?.[1];
  return tag === undefined || !tag.startsWith(`${os}-`);
};

export async function mergeArtifacts(
  root: string,
  ledgerFile: string,
  repoRoot: string,
): Promise<{ spike: string; os: string; result: string }[]> {
  const plan: { artifact: string; entry: Awaited<ReturnType<typeof readLedger>>["ledger"]["entries"][number] }[] = [];
  for (const d of await readdir(root, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    // WR-02: only what ci.yml uploads; a wrong or partial download must not look like a merge.
    if (!/^spikes-(macos|windows)-latest$/.test(d.name)) throw new Error(`unexpected artifact: ${d.name}`);
    const artifact = join(root, d.name);
    if (!(await stat(join(artifact, "ledger.json")).catch(() => null))) throw new Error(`artifact ${d.name} has no ledger.json`);
    const { ledger } = await readLedger(join(artifact, "ledger.json"));
    for (const entry of ledger.entries) {
      if (entry.os === "linux") continue;
      for (const f of entry.fixtures) if (badFixture(f, entry.os)) throw new Error(`fixture path outside ${FIX}: ${f}`);
      plan.push({ artifact, entry });
    }
  }
  if (!plan.length) throw new Error("nothing to merge: no non-linux ledger entries in the artifacts");
  // WR-03: stage every copy first, so a failed copy changes nothing; the leftovers (.new) are always removed.
  const staged: { dst: string; tmp: string }[] = [];
  try {
    for (const { artifact, entry } of plan) {
      for (const f of entry.fixtures) {
        const dst = join(repoRoot, f);
        const tmp = `${dst}.new`;
        await rm(tmp, { recursive: true, force: true });
        await mkdir(join(dst, ".."), { recursive: true });
        staged.push({ dst, tmp });
        await cp(join(artifact, "fixtures", f.slice(FIX.length)), tmp, { recursive: true });
      }
    }
    // Swap, never delete first: keep the old folder until the new one is in place.
    for (const { dst, tmp } of staged) {
      const old = `${dst}.old`;
      await rm(old, { recursive: true, force: true });
      try {
        await rename(dst, old);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      }
      await rename(tmp, dst);
      await rm(old, { recursive: true, force: true });
    }
  } finally {
    for (const { tmp } of staged) await rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
  // The ledger is written last, so it never names fixtures that were not swapped in.
  const merged: { spike: string; os: string; result: string }[] = [];
  for (const { entry } of plan) {
    const { pending: _p, ...rest } = entry;
    await upsertEntry(ledgerFile, rest);
    merged.push({ spike: entry.spike, os: entry.os, result: entry.result });
  }
  return merged;
}
