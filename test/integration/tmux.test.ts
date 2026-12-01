import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runToEnd } from "../../src/platform/spawn";
import { startTui } from "../spikes/harness/tmux";

// Bun.spawnSync throws (not a non-zero exit) when tmux is missing, so look it up instead.
const has = process.platform !== "win32" && Bun.which("tmux") !== null;

test.skipIf(!has)("real tmux: env reaches the command, text typed, server killed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lo3-"));
  const tui = await startTui({ cwd: dir, env: { LO3_MARK: "env-ok" }, command: ["sh", "-c", "echo $LO3_MARK; exec cat"] });
  try {
    await tui.waitFor(async () => (await tui.capture()).includes("env-ok"), 10000, "env mark");
    await tui.type("hello-tmux");
    await tui.waitFor(async () => (await tui.capture()).includes("hello-tmux"), 10000, "typed text");
  } finally {
    await tui.stop();
    rmSync(dir, { recursive: true, force: true });
  }
  expect((await runToEnd("tmux", ["-L", tui.name, "has-session"])).code).not.toBe(0);
}, 30000);
