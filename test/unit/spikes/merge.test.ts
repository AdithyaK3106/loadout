import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readLedger, upsertEntry, type LedgerEntry } from "../../spikes/harness/ledger";
import { downloadRun, mergeArtifacts, secretHits } from "../../spikes/harness/merge";

const dirs: string[] = [];
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "merge-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const entry = (o: Partial<Omit<LedgerEntry, "pending">> = {}): Omit<LedgerEntry, "pending"> => ({
  spike: "S1", os: "linux", arch: "x64", claudeCode: "2.0.0", bun: "1.4.0", date: "2026-01-01",
  result: "go", runs: ["go"], numbers: {}, fixtures: [], fallback: null, notes: [], ...o,
});

async function artifact(root: string, name: string, entries: Omit<LedgerEntry, "pending">[], files: Record<string, string> = {}) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  for (const e of entries) await upsertEntry(path.join(dir, "ledger.json"), e);
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, "fixtures", rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, "fixtures", rel), text);
  }
}

describe("mergeArtifacts", () => {
  test("only non-linux merged, fixtures copied by swap, pending recomputed", async () => {
    const repo = tmp();
    const art = tmp();
    const ledger = path.join(repo, "evals", "ledger.json");
    await upsertEntry(ledger, entry());
    const dfix = "evals/fixtures/S1/darwin-arm64-2.0.0/run1";
    const wfix = "evals/fixtures/S1/win32-x64-2.0.0/run1";
    fs.mkdirSync(path.join(repo, dfix), { recursive: true });
    fs.writeFileSync(path.join(repo, dfix, "old.txt"), "old");
    await artifact(art, "spikes-macos-latest", [entry({ os: "darwin", arch: "arm64", fixtures: [dfix] }), entry({ os: "linux", result: "no-go" })], {
      "S1/darwin-arm64-2.0.0/run1/a.txt": "new",
      "S1/other/run1/b.txt": "unlisted",
    });
    await artifact(art, "spikes-windows-latest", [entry({ os: "win32", fixtures: [wfix] })], { "S1/win32-x64-2.0.0/run1/c.txt": "w" });
    const merged = await mergeArtifacts(art, ledger, repo);
    expect(merged.map((m) => m.os).sort()).toEqual(["darwin", "win32"]);
    const { ledger: l } = await readLedger(ledger);
    expect(l.entries).toHaveLength(3);
    expect(l.entries.find((e) => e.os === "linux")!.result).toBe("go");
    for (const e of l.entries) expect(e.pending).toEqual([]);
    expect(fs.existsSync(path.join(repo, dfix, "a.txt"))).toBe(true);
    expect(fs.existsSync(path.join(repo, dfix, "old.txt"))).toBe(false);
    expect(fs.existsSync(path.join(repo, "evals/fixtures/S1/other"))).toBe(false);
    expect(fs.existsSync(`${path.join(repo, dfix)}.old`)).toBe(false);
  });

  test("bad fixture path rejected, nothing written", async () => {
    const ok = "evals/fixtures/S1/darwin-arm64-2.0.0/run1";
    for (const bad of ["../x", "evals/fixtures/../../x", "src/x", "evals/fixtures/", "evals/fixtures/.", "evals/fixtures/S1", "evals/fixtures/.staging/x", "evals/fixtures/S1/linux-x64-2.0.0/run1", "evals/fixtures/S1/darwin-arm64-2.0.0/run1/x", "evals/fixtures/S1/../run1", `${ok}/../../..`]) {
      const repo = tmp();
      const art = tmp();
      const ledger = path.join(repo, "ledger.json");
      await artifact(art, "spikes-macos-latest", [entry({ os: "darwin", fixtures: [bad] })]);
      await expect(mergeArtifacts(art, ledger, repo)).rejects.toThrow();
      expect(fs.existsSync(ledger)).toBe(false);
    }
  });
});

describe("mergeArtifacts guards (WR-02)", () => {
  const run = async (setup: (art: string) => Promise<void> | void) => {
    const repo = tmp();
    const art = tmp();
    await setup(art);
    return mergeArtifacts(art, path.join(repo, "ledger.json"), repo);
  };
  test("empty download, missing ledger, wrong name, linux-only all throw", async () => {
    await expect(run(() => {})).rejects.toThrow("nothing to merge");
    await expect(run((a) => fs.mkdirSync(path.join(a, "spikes-macos-latest")))).rejects.toThrow("no ledger.json");
    await expect(run((a) => artifact(a, "other", [entry({ os: "darwin" })]))).rejects.toThrow("unexpected artifact");
    await expect(run((a) => artifact(a, "spikes-macos-latest", [entry()]))).rejects.toThrow("nothing to merge");
  });
});

describe("mergeArtifacts atomicity (WR-03)", () => {
  test("a failed copy leaves repo fixtures, ledger and no .new behind", async () => {
    const repo = tmp();
    const art = tmp();
    const ledger = path.join(repo, "ledger.json");
    const a = "evals/fixtures/S1/darwin-arm64-2.0.0/run1";
    const b = "evals/fixtures/S2/darwin-arm64-2.0.0/run1";
    fs.mkdirSync(path.join(repo, a), { recursive: true });
    fs.writeFileSync(path.join(repo, a, "old.txt"), "old");
    // S2's files are missing from the artifact, so its copy fails after S1's was staged.
    await artifact(art, "spikes-macos-latest", [entry({ os: "darwin", fixtures: [a] }), entry({ spike: "S2", os: "darwin", fixtures: [b] })], { "S1/darwin-arm64-2.0.0/run1/a.txt": "new" });
    await expect(mergeArtifacts(art, ledger, repo)).rejects.toThrow();
    expect(fs.existsSync(path.join(repo, a, "old.txt"))).toBe(true);
    expect(fs.existsSync(path.join(repo, a, "a.txt"))).toBe(false);
    expect(fs.existsSync(`${path.join(repo, a)}.new`)).toBe(false);
    expect(fs.existsSync(`${path.join(repo, b)}.new`)).toBe(false);
    expect(fs.existsSync(ledger)).toBe(false);
  });
});

describe("secretHits", () => {
  test("finds sk-ant- and literal, returns paths only", async () => {
    const d = tmp();
    fs.mkdirSync(path.join(d, "sub"));
    fs.writeFileSync(path.join(d, "sub", "a.txt"), "x sk-ant-oat01-zzz");
    fs.writeFileSync(path.join(d, "b.txt"), "has MYSECRETVALUE1");
    fs.writeFileSync(path.join(d, "c.txt"), "clean");
    const hits = await secretHits(d, ["MYSECRETVALUE1", ""]);
    expect(hits.sort()).toEqual(["b.txt", "sub/a.txt"]);
    expect(hits.join()).not.toContain("MYSECRET");
  });
});

describe("downloadRun", () => {
  test("runs gh with args array", async () => {
    let seen: unknown[] = [];
    await downloadRun("123", "/d", (async (c: string, a: string[]) => ((seen = [c, a]), { code: 0, stdout: "", stderr: "" })) as never);
    expect(seen).toEqual(["gh", ["run", "download", "123", "-D", "/d"]]);
  });
  test("non-numeric id throws before running", async () => {
    let called = false;
    const fake = (async () => ((called = true), { code: 0, stdout: "", stderr: "" })) as never;
    await expect(downloadRun("1;rm -rf", "/d", fake)).rejects.toThrow();
    expect(called).toBe(false);
  });
  test("failure reports stderr", async () => {
    const fake = (async () => ({ code: 1, stdout: "out", stderr: "boom" })) as never;
    await expect(downloadRun("1", "/d", fake)).rejects.toThrow("boom");
  });
});
