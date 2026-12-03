import { afterAll, beforeAll, expect, test } from "bun:test";
import fs from "node:fs";
import { join } from "node:path";
import { type NfrBin, buildNfrBin } from "../helpers/nfr-bin";

// PRD §7 requirements that need the compiled binary and do not depend on machine speed.
// The time budgets (NFR-3, NFR-4) live in test/perf/nfr-perf.test.ts (LOADOUT_PERF=1).
let x: NfrBin;
beforeAll(async () => { x = await buildNfrBin(); }, 90_000);
afterAll(() => x?.cleanup());

test("NFR-10: the binary is at most 130 MB", () => {
  expect(fs.statSync(x.bin).size).toBeLessThanOrEqual(130 * 1024 * 1024);
});

test("NFR-8: ten sessions at once keep their own state", async () => {
  const s = x.sandbox();
  const clients = await Promise.all(Array.from({ length: 10 }, () => x.connect(s)));
  const sid = (i: number) => `sess-MANY${String(i).padStart(4, "0")}`;
  for (let round = 0; round < 3; round++)
    await Promise.all(clients.map((c, i) => c.callTool({ name: "_hook_prompt", arguments: { hook_token: "f".repeat(32), session_id: sid(i), prompt: `Refactor module ${i} round ${round} and add pytest coverage for it`, cwd: x.tmp } })));
  for (let i = 0; i < 10; i++) {
    const state = JSON.parse(fs.readFileSync(join(s.home, "state", "sessions", `${sid(i)}.json`), "utf8"));
    expect([state.session_id, state.turn]).toEqual([sid(i), 3]);
  }
  await Promise.all(clients.map((c) => c.close()));
}, 90_000);
