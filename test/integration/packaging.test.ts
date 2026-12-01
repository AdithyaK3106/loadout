import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { compile, hostTarget, LOADOUT_ENTRY, outName } from "../../scripts/build";
import { runToEnd } from "../../src/platform/spawn";
import { realOs } from "../../src/platform/paths";

// The compiled binary must install from its own embedded registry, with no repo and no files beside it.
test.skipIf(process.platform === "win32")("a compiled binary installs from embedded assets", async () => {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pkg-")));
  try {
    const bin = path.join(d, outName("loadout", hostTarget()));
    await compile(LOADOUT_ENTRY, bin);
    const fakeClaude = path.join(d, "claude");
    fs.writeFileSync(fakeClaude, "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo '2.1.323 (Claude Code)'; else echo '{}'; fi\nexit 0\n", { mode: 0o755 });
    const home = path.join(d, "home");
    const claude = path.join(d, "cfg");
    fs.mkdirSync(claude);
    const env = { ...process.env, LOADOUT_HOME: home, CLAUDE_CONFIG_DIR: claude, LOADOUT_CLAUDE_BIN: fakeClaude, LOADOUT_ASSETS: "", LOADOUT_REGISTRY_DIR: "", LOADOUT_LEXICON_FILE: "" } as Record<string, string>;
    const r = await runToEnd(bin, ["install"], { os: { ...realOs(), cwd: d, env }, env });
    expect(r.stderr + r.stdout).not.toContain("ENOENT");
    if (r.code !== 0) console.log(r.stdout, r.stderr);
    expect(r.code).toBe(0);
    expect(fs.readdirSync(path.join(home, "registry", "items")).length).toBeGreaterThan(10);
    expect(fs.existsSync(path.join(home, "registry", "lexicon.yaml"))).toBe(true);
    expect(fs.readFileSync(path.join(claude, "agents", "loadout-scout.md"), "utf8")).toContain("name: loadout-scout");
    expect(fs.existsSync(path.join(claude, "skills", "loadout-status", "SKILL.md"))).toBe(true);
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
}, 120_000);
