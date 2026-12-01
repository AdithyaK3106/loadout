import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { LoadoutError } from "../../../src/platform/errors";
import { aggregate, aggregateByKey, readLedger, upsertEntry, type LedgerEntry } from "../../spikes/harness/ledger";

const dirs: string[] = [];
function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "ledger-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const entry = (o: Partial<Omit<LedgerEntry, "pending">> = {}): Omit<LedgerEntry, "pending"> => ({
  spike: "S1",
  os: "linux",
  arch: "x64",
  claudeCode: "2.0.0",
  bun: "1.4.0",
  date: "2026-01-01",
  result: "go",
  runs: ["go", "go", "go"],
  numbers: {},
  fixtures: [],
  fallback: null,
  notes: [],
  ...o,
});

describe("aggregate", () => {
  test("all agree", () => {
    expect(aggregate(["go", "go", "go"])).toBe("go");
    expect(aggregate(["no-go", "no-go", "no-go"])).toBe("no-go");
  });
  test("disagreement is flaky", () => expect(aggregate(["go", "no-go", "go"])).toBe("flaky"));
  test("empty throws", () => expect(() => aggregate([])).toThrow());
});

describe("ledger", () => {
  test("creates folder and file, linux entry is pending macOS and Windows", async () => {
    const f = path.join(tmp(), "evals", "ledger.json");
    await upsertEntry(f, entry());
    const { ledger } = await readLedger(f);
    expect(ledger.version).toBe(1);
    expect(ledger.entries).toHaveLength(1);
    expect(ledger.entries[0]!.pending).toEqual(["macOS", "Windows"]);
  });

  test("same key replaces", async () => {
    const f = path.join(tmp(), "l.json");
    await upsertEntry(f, entry({ notes: ["a"] }));
    await upsertEntry(f, entry({ notes: ["b"] }));
    const { ledger } = await readLedger(f);
    expect(ledger.entries).toHaveLength(1);
    expect(ledger.entries[0]!.notes).toEqual(["b"]);
  });

  test("different claudeCode keeps both", async () => {
    const f = path.join(tmp(), "l.json");
    await upsertEntry(f, entry());
    await upsertEntry(f, entry({ claudeCode: "2.1.0" }));
    expect((await readLedger(f)).ledger.entries).toHaveLength(2);
  });

  test("pending recomputed per spike when another OS arrives", async () => {
    const f = path.join(tmp(), "l.json");
    await upsertEntry(f, entry({ spike: "S2" }));
    await upsertEntry(f, entry());
    await upsertEntry(f, entry({ os: "darwin" }));
    const { ledger } = await readLedger(f);
    for (const e of ledger.entries.filter((x) => x.spike === "S1")) expect(e.pending).toEqual(["Windows"]);
    expect(ledger.entries.find((x) => x.spike === "S2")!.pending).toEqual(["macOS", "Windows"]);
  });

  test("pending is per Claude Code version", async () => {
    const f = path.join(tmp(), "l.json");
    for (const os of ["linux", "darwin", "win32"] as const) await upsertEntry(f, entry({ os }));
    await upsertEntry(f, entry({ claudeCode: "2.2.0" }));
    const { ledger } = await readLedger(f);
    expect(ledger.entries.find((x) => x.claudeCode === "2.2.0")!.pending).toEqual(["macOS", "Windows"]);
    for (const e of ledger.entries.filter((x) => x.claudeCode === "2.0.0")) expect(e.pending).toEqual([]);
  });

  test("osIndependent clears pending for the whole group", async () => {
    const f = path.join(tmp(), "l.json");
    await upsertEntry(f, entry({ osIndependent: "x" }));
    await upsertEntry(f, entry({ arch: "arm64" })); // unflagged re-run, same group
    await upsertEntry(f, entry({ spike: "S2" }));
    const { ledger } = await readLedger(f);
    for (const e of ledger.entries.filter((x) => x.spike === "S1")) expect(e.pending).toEqual([]);
    expect(ledger.entries.find((x) => x.spike === "S2")!.pending).toEqual(["macOS", "Windows"]);
  });

  test("invalid version throws LO-502", async () => {
    const f = path.join(tmp(), "l.json");
    fs.writeFileSync(f, '{"version":2}');
    const err = await readLedger(f).catch((e) => e);
    expect(err).toBeInstanceOf(LoadoutError);
    expect(err.code).toBe("LO-502");
  });

  test("corrupt main recovers from .bak", async () => {
    const f = path.join(tmp(), "l.json");
    await upsertEntry(f, entry());
    await upsertEntry(f, entry({ claudeCode: "2.1.0" })); // rotates a parseable .bak
    fs.writeFileSync(f, "{not json");
    const r = await readLedger(f);
    expect(r.recovered).toBe(true);
    expect(r.ledger.entries).toHaveLength(1);
  });

  test("missing file gives empty ledger", async () => {
    expect(await readLedger(path.join(tmp(), "none.json"))).toEqual({
      ledger: { version: 1, entries: [] },
      recovered: false,
    });
  });
});

describe("aggregateByKey", () => {
  test("agree, disagree, missing, empty", () => {
    expect(aggregateByKey([{ a: "go", b: "no-go" }, { a: "go", b: "no-go" }, { a: "go", b: "no-go" }])).toEqual({ a: "go", b: "no-go" });
    expect(aggregateByKey([{ a: "go" }, { a: "no-go" }, { a: "go" }])).toEqual({ a: "flaky" });
    expect(aggregateByKey([{ a: "go" }, {}, { a: "go" }])).toEqual({ a: "flaky" });
    expect(aggregateByKey([])).toEqual({});
  });
});
