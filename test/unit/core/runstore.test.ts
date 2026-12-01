import { expect, test } from "bun:test";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveRun } from "../../../src/core/runs/store";

test("saving a run keeps .loadout out of git without touching a .gitignore the user wrote (dogfood)", async () => {
  const dir = fs.mkdtempSync(join(tmpdir(), "lo-store-"));
  try {
    await saveRun(dir, { run_id: "rabcde", phases: [] } as any);
    expect(fs.readFileSync(join(dir, ".loadout", ".gitignore"), "utf8")).toBe("*\n");
    fs.writeFileSync(join(dir, ".loadout", ".gitignore"), "mine\n");
    await saveRun(dir, { run_id: "rabcde", phases: [] } as any);
    expect(fs.readFileSync(join(dir, ".loadout", ".gitignore"), "utf8")).toBe("mine\n");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
