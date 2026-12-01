import { expect, test } from "bun:test";
import path from "node:path";

const yml = await Bun.file(path.resolve(import.meta.dir, "../../../.github/workflows/ci.yml")).text();

// WR-08: the spikes job holds the OAuth token, so third-party code must not move under a tag.
test("every action is pinned to a full commit SHA", () => {
  const uses = [...yml.matchAll(/^\s*- uses: (\S+)/gm)].map((m) => m[1]!);
  expect(uses.length).toBeGreaterThan(0);
  for (const u of uses) expect(u, u).toMatch(/@[0-9a-f]{40}$/);
});

test("checkout never persists credentials", () => {
  const n = yml.match(/actions\/checkout@/g)!.length;
  expect(yml.match(/persist-credentials: false/g)?.length).toBe(n);
});
