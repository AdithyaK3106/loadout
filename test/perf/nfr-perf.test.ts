import { afterAll, beforeAll, expect, test } from "bun:test";
import { type NfrBin, buildNfrBin } from "../helpers/nfr-bin";

// Hard time budgets from PRD §7. Machine dependent, so they run only with LOADOUT_PERF=1.
// Timings are medians of several starts: one slow start on a shared runner is noise, a slow median is a regression.
// Windows process start is slower, so it gets twice the time budget.
const on = process.env.LOADOUT_PERF === "1";
if (!on) console.log("skipping test/perf/nfr-perf.test.ts: set LOADOUT_PERF=1 to run the time budgets");
const t = test.skipIf(!on);
const slack = process.platform === "win32" ? 2 : 1;
const median = (ms: number[]) => ms.sort((a, b) => a - b)[Math.floor(ms.length / 2)]!;
let x: NfrBin;
beforeAll(async () => { if (on) x = await buildNfrBin(); }, 90_000);
afterAll(() => x?.cleanup());

t("NFR-3: the gateway answers within 300 ms of starting", async () => {
  const s = x.sandbox();
  const ms: number[] = [];
  for (let i = 0; i < 7; i++) {
    const t0 = performance.now();
    const c = await x.connect(s);
    ms.push(performance.now() - t0);
    await c.close();
  }
  expect(median(ms)).toBeLessThanOrEqual(300 * slack);
}, 60_000);

t("NFR-4: the status line takes at most 50 ms and a command hook at most 80 ms, startup included", () => {
  const s = x.sandbox();
  const time = (args: string[]) => {
    const ms: number[] = [];
    for (let i = 0; i < 11; i++) {
      const t0 = performance.now();
      const r = Bun.spawnSync([x.bin, ...args], { env: x.envOf(s), stdin: Buffer.from(JSON.stringify({ session_id: "sess-NFR00001", cwd: x.tmp })) });
      ms.push(performance.now() - t0);
      expect(r.exitCode).toBe(0);
    }
    return median(ms);
  };
  expect(time(["statusline"])).toBeLessThanOrEqual(50 * slack);
  expect(time(["hook", "session-start"])).toBeLessThanOrEqual(80 * slack);
}, 60_000);
