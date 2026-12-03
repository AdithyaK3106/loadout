import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { handoffPath } from "../../../src/core/runs/gates";

test("A2: a symlinked project dir does not make every handoff path 'leave the project'", async () => {
  if (process.platform === "win32") return;
  const real = fs.mkdtempSync(path.join(os.tmpdir(), "gl-real-"));
  const link = `${real}-link`;
  fs.symlinkSync(real, link);
  try {
    expect(await handoffPath(link, ".loadout/runs/r1/code.md")).toBe(path.join(link, ".loadout/runs/r1/code.md"));
    fs.symlinkSync(os.tmpdir(), path.join(real, "esc"));
    await expect(handoffPath(link, "esc/x.md")).rejects.toThrow();
    await expect(handoffPath(link, "../x.md")).rejects.toThrow();
  } finally { fs.rmSync(link, { force: true }); fs.rmSync(real, { recursive: true, force: true }); }
});
