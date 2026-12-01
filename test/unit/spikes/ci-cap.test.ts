import { expect, test } from "bun:test";
import { addCost } from "../../spikes/run";
import { capFromEnv, nextCap, runSpikes, type Child } from "../../spikes/ci";

const quiet = async (f: () => Promise<number>) => {
  const log = console.log;
  console.log = () => {};
  try {
    return await f();
  } finally {
    console.log = log;
  }
};
const fake = (res: Record<string, { code?: number; cost?: number; output?: string }>, calls: [string, number][] = []): Child => async (id, rem) => {
  calls.push([id, rem]);
  const r = res[id] ?? {};
  return { code: r.code ?? 0, cost: r.cost, output: r.output ?? "" };
};

test("capFromEnv", () => {
  expect(() => capFromEnv({})).toThrow("not set"); // IN-01: unset never means a billed default
  expect(capFromEnv({ COST_CAP_USD: "0.66" })).toBe(0.66);
  for (const v of ["", "abc", "0", "-1", "Infinity"]) expect(() => capFromEnv({ COST_CAP_USD: v })).toThrow();
});

test("nextCap and addCost cap", () => {
  expect(nextCap(0.66, 0.2)).toBeCloseTo(0.46);
  expect(() => addCost(0, 0.5, 1, 0.4)).toThrow("above $0.4");
});

test("budget exhausted lists pending, exit 1", async () => {
  const calls: [string, number][] = [];
  expect(await quiet(() => runSpikes(["S1", "S2", "S3"], 0.1, fake({ S1: { cost: 0.095 } }, calls)))).toBe(1);
  expect(calls.map((c) => c[0])).toEqual(["S1"]);
});

test("IN-01: a negative reported cost never raises the remaining cap", async () => {
  const calls: [string, number][] = [];
  await quiet(() => runSpikes(["S1", "S2"], 0.5, fake({ S1: { cost: -5 } }, calls)));
  expect(calls[1]![1]).toBe(0.5);
});

test("missing cost charges the allotment", async () => {
  const calls: [string, number][] = [];
  await quiet(() => runSpikes(["S1", "S2"], 0.5, fake({}, calls)));
  expect(calls.length).toBe(1);
});

test("failed child: later spikes still run, exit 1", async () => {
  const calls: [string, number][] = [];
  expect(await quiet(() => runSpikes(["S1", "S2"], 1, fake({ S1: { code: 1, cost: 0.1 }, S2: { cost: 0.1 } }, calls)))).toBe(1);
  expect(calls.map((c) => c[0])).toEqual(["S1", "S2"]);
});

test("TUI reserve taken once", async () => {
  const calls: [string, number][] = [];
  await quiet(() => runSpikes(["S4", "S14"], 1, fake({ S4: { cost: 0 }, S14: { cost: 0 } }, calls)));
  expect(calls[0]![1]).toBeCloseTo(0.85);
  expect(calls[1]![1]).toBeCloseTo(0.85);
});

test("hard stops exit 3 and skip the rest", async () => {
  for (const output of ["guard: real Claude Code config changed during run 1", "S11 is no-go. Stop: build no fallback."]) {
    const calls: [string, number][] = [];
    expect(await quiet(() => runSpikes(["S1", "S2"], 1, fake({ S1: { code: 1, cost: 0, output } }, calls)))).toBe(3);
    expect(calls.length).toBe(1);
  }
});

test("child env: named pass-through only", async () => {
  const src = await Bun.file(import.meta.dir + "/../../spikes/ci.ts").text();
  expect(src).not.toContain("...process.env");
});
