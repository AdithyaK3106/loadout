import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { refreshUpdate, updateNotice } from "../../../src/core/update-notice";
import { setSetting } from "../../../src/core/settings";
import { realOs } from "../../../src/platform/paths";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const world = () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "upd-"));
  dirs.push(home);
  return { home, os: { ...realOs(), env: { ...process.env, LOADOUT_HOME: home } } };
};
const DAY = 24 * 3_600_000;

test("the check runs at most once a day, and a failed check is only a later retry", async () => {
  const w = world();
  let calls = 0;
  const ok = async () => (calls++, "v0.3.0");
  await refreshUpdate(w.os, { check: ok, now: 1000 });
  await refreshUpdate(w.os, { check: ok, now: 1000 + DAY - 1 });
  expect(calls).toBe(1);
  await refreshUpdate(w.os, { check: ok, now: 1000 + DAY });
  expect(calls).toBe(2);
  const w2 = world();
  await refreshUpdate(w2.os, { check: async () => { throw new Error("offline"); }, now: 1 });
  await refreshUpdate(w2.os, { check: ok, now: 2 });
  expect(calls).toBe(2); // a failure also counts as today's try
});

test("one line, once per version, only for a newer one, and it can be switched off", async () => {
  const w = world();
  expect(await updateNotice(w.os, "v0.2.1")).toBeUndefined(); // nothing checked yet
  await refreshUpdate(w.os, { check: async () => "v0.3.0", now: 1 });
  const line = await updateNotice(w.os, "v0.2.1");
  expect(line).toContain("v0.3.0");
  expect(line).toContain("loadout ai update");
  expect(await updateNotice(w.os, "v0.2.1")).toBeUndefined(); // already told
  expect(await updateNotice(w.os, "v0.2.1")).toBeUndefined(); // once per version
  expect(await updateNotice(w.os, "v0.3.0")).toBeUndefined(); // up to date
  expect((await setSetting(w.home, "updates.notice", "false")).ok).toBe(true);
  expect(await updateNotice(w.os, "v0.2.1")).toBeUndefined();
});

test("a binary run from npm is pointed at npm", async () => {
  const w = world();
  await refreshUpdate(w.os, { check: async () => "v0.3.0", now: 1 });
  expect(await updateNotice(w.os, "v0.2.1", "/usr/lib/node_modules/getloadout-linux-x64/bin/loadout")).toContain("npm install -g getloadout@latest");
});
