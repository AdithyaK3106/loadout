import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { runToEnd } from "../../src/platform/spawn";

const RUN = join(import.meta.dir, "..", "spikes", "run.ts");
const LEDGER = join(import.meta.dir, "..", "..", "evals", "ledger.json");
const ledger = () => (existsSync(LEDGER) ? readFileSync(LEDGER, "utf8") : null);

// --no-env-file: Bun would load a token from .env whatever env the child gets, and start a real paid spike.
describe("spike runner refusals", () => {
  test("no token: exit 1, names variable, ledger untouched", async () => {
    const before = ledger();
    const r = await runToEnd(process.execPath, ["--no-env-file", RUN, "S11"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("CLAUDE_CODE_OAUTH_TOKEN");
    expect(r.stderr).toContain("claude setup-token");
    expect(ledger()).toBe(before);
  });
  test("unknown spike: exit 2", async () => {
    const r = await runToEnd(process.execPath, ["--no-env-file", RUN, "S99"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("S11");
  });
  test("e2e ids: unknown name exit 2, known name in any case resolves (stops at the token check)", async () => {
    const bad = await runToEnd(process.execPath, ["--no-env-file", RUN, "E2E-nope"]);
    expect(bad.code).toBe(2);
    expect(bad.stderr).toContain("test/e2e/nope.ts");
    const ok = await runToEnd(process.execPath, ["--no-env-file", RUN, "e2e-SLICE1"]);
    expect(ok.code).toBe(1);
    expect(ok.stderr).toContain("CLAUDE_CODE_OAUTH_TOKEN");
  });
  test("no args: exit 2", async () => {
    const r = await runToEnd(process.execPath, ["--no-env-file", RUN]);
    expect(r.code).toBe(2);
  });
});
