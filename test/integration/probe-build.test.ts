import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ENTRY, compile } from "../../scripts/build";
import { runToEnd } from "../../src/platform/spawn";
import { measureStartup } from "../spikes/harness/startup";

let tmp: string;
let bin: string;

beforeAll(async () => {
  tmp = await mkdtemp(join(tmpdir(), "loadout-probe-build-"));
  bin = join(tmp, "probe" + (process.platform === "win32" ? ".exe" : ""));
  await compile(ENTRY, bin);
}, 60000);
afterAll(() => rm(tmp, { recursive: true, force: true }));

const logLines = async (d: string) =>
  (await readFile(join(d, "hooks.jsonl"), "utf8")).trim().split("\n").map((l) => JSON.parse(l));

test("compiled binary exists", async () => {
  expect((await stat(bin)).size).toBeGreaterThan(0);
});

test("hook logs stdin, prints nothing, exits 0", async () => {
  const d = await mkdtemp(join(tmp, "h-"));
  const input = '{"hook_event_name":"SessionStart","x":"héllo ✓ 日本"}';
  const r = await runToEnd(bin, ["hook", "SessionStart", "--dir", d], { input });
  expect(r.code).toBe(0);
  expect(r.stdout).toBe("");
  const lines = await logLines(d);
  expect(lines).toHaveLength(1);
  expect(lines[0].event).toBe("SessionStart");
  expect(lines[0].stdin).toBe(input);
  expect(lines[0].truncated).toBe(false);
  expect(typeof lines[0].durationMs).toBe("number");
  expect(typeof lines[0].uptimeMs).toBe("number");
});

test("hook caps stdin at 1 MiB", async () => {
  const d = await mkdtemp(join(tmp, "h-"));
  const r = await runToEnd(bin, ["hook", "Big", "--dir", d], { input: "a".repeat(2 * 1048576) });
  expect(r.code).toBe(0);
  const [rec] = await logLines(d);
  expect(Buffer.byteLength(rec.stdin)).toBeLessThanOrEqual(1048576);
  expect(rec.truncated).toBe(true);
}, 30000);

for (const args of [["bogus"], ["mcp"]]) {
  test(`usage error exits 1 with empty stdout: ${args.join(" ")}`, async () => {
    const r = await runToEnd(bin, args);
    expect(r.code).toBe(1);
    expect(r.stdout).toBe("");
  });
}

test("measureStartup reports ordered percentiles", async () => {
  const m = await measureStartup(bin, 3);
  expect(m.n).toBe(3);
  for (const v of [m.hookMsP50, m.hookMsP95, m.mcpInitMsP50, m.mcpInitMsP95]) expect(v).toBeGreaterThan(0);
  expect(m.hookMsP50).toBeLessThanOrEqual(m.hookMsP95);
  expect(m.mcpInitMsP50).toBeLessThanOrEqual(m.mcpInitMsP95);
}, 30000);

test.skipIf(process.platform === "win32")("measureStartup rejects when the probe exits without replying", async () => {
  const stub = join(tmp, "silent.sh");
  await writeFile(stub, "#!/bin/sh\nexit 0\n");
  await chmod(stub, 0o755);
  await expect(measureStartup(stub, 1)).rejects.toThrow("before replying");
}, 5000);
