import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cardsCmd } from "../../../src/cli/cards";

// cardsCmd reads the real process env, so each test points LOADOUT_HOME at a tmp dir (tests in this file run one at a time).
let dir = "";
const saved = process.env.LOADOUT_HOME;
const real = { out: process.stdout.write, err: process.stderr.write };
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "cards-cmd-")); process.env.LOADOUT_HOME = dir; });
afterEach(() => {
  process.stdout.write = real.out;
  process.stderr.write = real.err;
  if (saved === undefined) delete process.env.LOADOUT_HOME; else process.env.LOADOUT_HOME = saved;
  fs.rmSync(dir, { recursive: true, force: true });
});
async function run(args: string[]) {
  let out = "";
  let err = "";
  process.stdout.write = ((s: string) => ((out += s), true)) as typeof process.stdout.write;
  process.stderr.write = ((s: string) => ((err += s), true)) as typeof process.stderr.write;
  return { code: await cardsCmd(args), out, err };
}

test("no subcommand, an unknown one and make with nothing to make print the usage and exit 2", async () => {
  for (const a of [[], ["bogus"], ["make"], ["make", "--redo"]]) {
    const r = await run(a);
    expect(r.code, a.join(" ")).toBe(2);
    expect(r.err).toStartWith("usage: loadout cards list");
  }
});

test("list shows every skill of the registry with 'no card' on a fresh home", async () => {
  const r = await run(["list"]);
  expect(r.code).toBe(0);
  const lines = r.out.trim().split("\n");
  expect(lines.length).toBeGreaterThan(0);
  for (const l of lines) expect(l).toMatch(/^\S+  (no card|stale|not tested|in use|failed)/);
});

test("make names an id that is not a skill, counts it as a failure and spends nothing", async () => {
  const r = await run(["make", "no/such-skill"]);
  expect(r.code).toBe(1);
  expect(r.out).toContain("no/such-skill: not a skill in the registry");
  expect(r.out).toContain("total $0.000");
});
