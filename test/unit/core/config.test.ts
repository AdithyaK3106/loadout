import { expect, test } from "bun:test";
import { mkdtemp, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../../../src/core/config";

test("loadConfig creates 0600 file, stable token", async () => {
  const home = await mkdtemp(join(tmpdir(), "lo-cfg-"));
  const a = await loadConfig(home);
  expect(a.hook_token).toMatch(/^[0-9a-f]{32}$/);
  if (process.platform !== "win32") expect((await stat(join(home, "config.json"))).mode & 0o777).toBe(0o600);
  expect((await loadConfig(home)).hook_token).toBe(a.hook_token);
});
