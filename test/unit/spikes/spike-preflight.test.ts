import { describe, expect, test } from "bun:test";
import type { Os } from "../../../src/platform/paths";
import { realOs } from "../../../src/platform/paths";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeCheck, loadSpike } from "../../spikes/run";

const os = (env: Record<string, string>): Os => ({ ...realOs(), env });

describe("claudeCheck", () => {
  test("noClaude skips token and binary", async () => {
    expect(await claudeCheck({ noClaude: true }, os({}))).toEqual({ token: "", version: "none" });
  });
  test("missing token is refused", async () => {
    const r = await claudeCheck({}, os({}));
    expect("error" in r && r.error).toContain("CLAUDE_CODE_OAUTH_TOKEN");
    expect("error" in r && r.error).toContain("claude setup-token");
  });
  test("missing pinned binary is refused", async () => {
    const r = await claudeCheck({}, os({ CLAUDE_CODE_OAUTH_TOKEN: "t", LOADOUT_CLAUDE_BIN: "/nonexistent/claude" }));
    expect("error" in r && r.error).toContain("pinned Claude Code");
  });
});

describe("loadSpike", () => {
  const dir = fs.mkdtempSync(join(tmpdir(), "loadout-loadspike-"));
  test("missing file is unknown (undefined)", async () => {
    expect(await loadSpike(join(dir, "nope.ts"), "nope")).toBeUndefined();
  });
  test("an import error is thrown, not reported as unknown", async () => {
    const f = join(dir, "broken.ts");
    fs.writeFileSync(f, 'import "./missing-dep";\nexport const broken = {};\n');
    await expect(loadSpike(f, "broken")).rejects.toThrow("missing-dep");
    const g = join(dir, "boom.ts");
    fs.writeFileSync(g, 'throw new Error("boom at load");\n');
    await expect(loadSpike(g, "boom")).rejects.toThrow("boom at load");
  });
  test("a module returns its named export", async () => {
    const f = join(dir, "ok.ts");
    fs.writeFileSync(f, "export const ok = { id: 'X' };\n");
    expect((await loadSpike(f, "ok")) as unknown).toEqual({ id: "X" });
  });
});
