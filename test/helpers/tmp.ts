import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A tmp dir that is removed when the test process exits, so a test never has to track its own cleanup.
const made: string[] = [];
export function tmpDir(prefix: string): string {
  if (!made.length) process.on("exit", () => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
  const d = fs.mkdtempSync(join(tmpdir(), prefix));
  made.push(d);
  return d;
}
