import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

// WR-06: a cached secret-tool in a cache dir the user does not own exclusively must not be run.
test.if(process.platform === "linux")("refuses a group/other-writable tool cache", () => {
  const xdg = mkdtempSync(join(tmpdir(), "ks-cache-"));
  dirs.push(xdg);
  const cache = join(xdg, "loadout-libsecret-tools");
  mkdirSync(join(cache, "usr", "bin"), { recursive: true });
  writeFileSync(join(cache, "usr", "bin", "secret-tool"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  chmodSync(cache, 0o777);
  const r = spawnSync(process.execPath, ["--no-env-file", join(import.meta.dir, "fixtures", "keyring-session.ts"), "true"], {
    encoding: "utf8",
    env: { PATH: "/nonexistent", XDG_CACHE_HOME: xdg, HOME: xdg },
  });
  expect(r.status).toBe(3);
  expect(r.stderr).toContain("unsafe tool cache");
});
