import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { logEvent, pruneEvents, redact } from "../../../src/core/events";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const home = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "ev-")); dirs.push(d); return d; };
const T = Date.UTC(2026, 10, 22, 12);

test("writes one JSON line per event under the date", async () => {
  const h = home();
  await logEvent(h, "sess-AAAA1111", "route", { words: 3 }, T);
  await logEvent(h, "sess-AAAA1111", "skip", { reason: "raw" }, T);
  const lines = fs.readFileSync(path.join(h, "events", "2026-11-22", "sess-AAAA1111.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  expect(lines.map((l) => l.kind)).toEqual(["route", "skip"]);
  expect(lines[0]).toMatchObject({ v: 1, sid: "sess-AAAA1111", ts: "2026-11-22T12:00:00.000Z", data: { words: 3 } });
});
test("bad sid writes nothing and does not throw", async () => {
  const h = home();
  await logEvent(h, "../evil", "route", {}, T);
  expect(fs.existsSync(path.join(h, "events"))).toBe(false);
});
test("unwritable home does not throw", async () => { await logEvent("/proc/nope/x", "sess-AAAA1111", "route", {}, T); });
test("redact scrubs secrets, trims, drops functions", () => {
  const r = redact({ a: "key sk-abcdefghijkl1234", b: "Authorization: Bearer abc123", c: "x".repeat(500), f: () => 1, n: 2, l: ["ghp_" + "a".repeat(20)] }) as any;
  expect(r.a).not.toContain("sk-abc");
  expect(r.b).not.toContain("abc123");
  expect(r.c.length).toBe(200);
  expect(r.f).toBeUndefined();
  expect(r.n).toBe(2);
  expect(r.l[0]).toBe("[redacted]");
});
test("prune removes only old days", async () => {
  const h = home();
  for (const d of ["2026-10-01", "2026-11-20", "junk"]) fs.mkdirSync(path.join(h, "events", d), { recursive: true });
  expect(await pruneEvents(h, T, true)).toEqual(["would remove events 2026-10-01"]);
  expect(fs.existsSync(path.join(h, "events", "2026-10-01"))).toBe(true);
  await pruneEvents(h, T);
  expect(fs.readdirSync(path.join(h, "events")).sort()).toEqual(["2026-11-20", "junk"]);
});

test("a pruned events folder is created again on the next event", async () => {
  const h = home();
  await logEvent(h, "sess-AAAA1111", "route", {}, T);
  fs.rmSync(path.join(h, "events"), { recursive: true });
  await logEvent(h, "sess-AAAA1111", "route", {}, T); // fails silently, clears the cache
  await logEvent(h, "sess-AAAA1111", "route", {}, T);
  expect(fs.readFileSync(path.join(h, "events", "2026-11-22", "sess-AAAA1111.jsonl"), "utf8").trim().split("\n")).toHaveLength(1);
});
