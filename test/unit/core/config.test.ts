import { expect, test } from "bun:test";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { loadConfig } from "../../../src/core/config";
import { tmpDir } from "../../helpers/tmp";

test("loadConfig creates 0600 file, stable token", async () => {
  const home = tmpDir("lo-cfg-");
  const a = await loadConfig(home);
  expect(a.hook_token).toMatch(/^[0-9a-f]{32}$/);
  if (process.platform !== "win32") expect((await stat(join(home, "config.json"))).mode & 0o777).toBe(0o600);
  expect((await loadConfig(home)).hook_token).toBe(a.hook_token);
});

test("A3: gateways starting together end up with one token", async () => {
  const home = tmpDir("lo-cfg-");
  const all = await Promise.all(Array.from({ length: 6 }, () => loadConfig(home)));
  expect(new Set(all.map((c) => c.hook_token)).size).toBe(1);
  expect((await loadConfig(home)).hook_token).toBe(all[0]!.hook_token);
});
