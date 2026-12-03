import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { popRun, pushRun, readHistory, type Run } from "../../../src/core/add/history";

const dirs: string[] = [];
const home = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "hist-")); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const run = (n: number): Run => ({ at: `t${n}`, adopted: [`a/${n}`], undone: [] });

test("no file, a corrupt file or odd content reads as no history", async () => {
  const h = home();
  expect(await readHistory(h)).toEqual([]);
  fs.mkdirSync(path.join(h, "state"));
  fs.writeFileSync(path.join(h, "state", "add-history.json"), "{not json");
  expect(await readHistory(h)).toEqual([]);
  fs.writeFileSync(path.join(h, "state", "add-history.json"), JSON.stringify({ runs: "x" }));
  expect(await readHistory(h)).toEqual([]);
});

test("pop returns the newest run and removes it; popping an empty history gives undefined", async () => {
  const h = home();
  expect(await popRun(h)).toBeUndefined();
  await pushRun(h, run(1));
  await pushRun(h, run(2));
  expect(await popRun(h)).toEqual(run(2));
  expect(await readHistory(h)).toEqual([run(1)]);
  expect(await popRun(h)).toEqual(run(1));
  expect(await popRun(h)).toBeUndefined();
});

test("only the last 100 runs are kept, and concurrent pushes all land", async () => {
  const h = home();
  // 20 at once (more outlasts the lock's wait budget on Windows), the rest one by one.
  await Promise.all(Array.from({ length: 20 }, (_, i) => pushRun(h, run(i))));
  for (let i = 20; i < 105; i++) await pushRun(h, run(i));
  const r = await readHistory(h);
  expect(r).toHaveLength(100);
  expect(new Set(r.map((x) => x.at)).size).toBe(100);
});
