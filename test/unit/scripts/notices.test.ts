import { expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..", "..", "..");

test("notices credit every registry source", async () => {
  const notices = await readFile(join(ROOT, "THIRD_PARTY_NOTICES.md"), "utf8");
  const dir = join(ROOT, "registry", "items");
  let sources = 0;
  for (const f of await readdir(dir)) {
    const source = (Bun.YAML.parse(await readFile(join(dir, f), "utf8")) as { source?: { repo: string; commit: string; license: string } }).source;
    if (!source) continue;
    sources++;
    const row = notices.split(/\r?\n/).find((l) => l.includes(source.repo) && l.includes(source.commit));
    expect(row, `${f}: ${source.repo} ${source.commit}`).toContain(source.license);
  }
  expect(sources).toBeGreaterThan(0);
});
