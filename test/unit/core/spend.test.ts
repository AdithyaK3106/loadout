import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { addSpend, capState, estimateUsd, readLedger, setIgnore } from "../../../src/core/spend";
import { clean, sandbox } from "../../helpers/ai";

afterEach(clean);
const DEC = new Date(2026, 11, 15).getTime();
const JAN = new Date(2027, 0, 2).getTime();

test("one ledger per local calendar month, split into scout and workers", async () => {
  const { home } = sandbox();
  await addSpend(home, "scout", 0.004, DEC);
  await addSpend(home, "workers", 0.5, DEC);
  await addSpend(home, "scout", 0.006, DEC);
  expect(await readLedger(home, DEC)).toMatchObject({ scout: 0.01, workers: 0.5, ignore: false });
  expect(fs.existsSync(path.join(home, "spend-2026-12.json"))).toBe(true);
  expect(await readLedger(home, JAN)).toMatchObject({ scout: 0, workers: 0 });
});

test("concurrent adds all land; junk amounts are ignored", async () => {
  const { home } = sandbox();
  await Promise.all(Array.from({ length: 10 }, () => addSpend(home, "scout", 0.001, DEC)));
  for (const bad of [-1, Number.NaN, Infinity]) await addSpend(home, "scout", bad, DEC);
  expect((await readLedger(home, DEC)).scout).toBeCloseTo(0.01, 6);
});

test("the cap is hit at or over it, never with none, and not while ignored this month", async () => {
  const { home } = sandbox();
  await addSpend(home, "workers", 10, DEC);
  expect(capState(await readLedger(home, DEC), 10)).toEqual({ spent: 10, cap: 10, hit: true });
  expect(capState(await readLedger(home, DEC), 11).hit).toBe(false);
  expect(capState(await readLedger(home, DEC), "none").hit).toBe(false);
  await setIgnore(home, true, DEC);
  expect(capState(await readLedger(home, DEC), 10).hit).toBe(false);
  expect(capState(await readLedger(home, JAN), 0).hit).toBe(true);
});

test("workers are estimated from token counts and the model's price; unknown models cost as opus", () => {
  const u = { input: 1e6, output: 1e6, cache_read: 1e6, cache_creation: 1e6 };
  expect(estimateUsd("claude-sonnet-5-5", u)).toBeCloseTo(2 + 10 + 0.1 + 2.5, 6);
  expect(estimateUsd("haiku", u)).toBeCloseTo(0.1 + 0.5 + 0.01 + 0.125, 6);
  expect(estimateUsd("session", u)).toBe(estimateUsd("claude-opus-5-5", u));
});

test("older model generations keep their own, higher price", () => {
  const u = { input: 1e6, output: 0, cache_read: 0, cache_creation: 0 };
  expect(estimateUsd("claude-haiku-4-5-20251001", u)).toBe(1);
  expect(estimateUsd("claude-sonnet-4-6", u)).toBe(3);
  expect(estimateUsd("claude-opus-4-8", u)).toBe(5);
});
