import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrateLibraryKeys } from "../../../src/core/library/migrate";
import { legacyLibKey, libKey } from "../../../src/core/types";

const setup = () => {
  const home = mkdtempSync(join(tmpdir(), "mig-"));
  mkdirSync(join(home, "library", "_cards"), { recursive: true });
  return home;
};
const lib = (home: string, ...p: string[]) => join(home, "library", ...p);

test("renames dir, agent file and cards once; second run is a no-op", async () => {
  const home = setup();
  const id = "a/_internal";
  const old = legacyLibKey(id);
  mkdirSync(lib(home, old));
  writeFileSync(lib(home, old, "SKILL.md"), "x");
  writeFileSync(lib(home, `${old}.md`), "agent");
  mkdirSync(lib(home, "_cards", old));
  const r = await migrateLibraryKeys(home, [id, "plain/id"]);
  expect(r.renamed).toHaveLength(3);
  expect(existsSync(lib(home, libKey(id), "SKILL.md"))).toBe(true);
  expect(existsSync(lib(home, `${libKey(id)}.md`))).toBe(true);
  expect(existsSync(lib(home, "_cards", libKey(id)))).toBe(true);
  expect(existsSync(lib(home, old))).toBe(false);
  expect((await migrateLibraryKeys(home, [id])).renamed).toEqual([]);
});

test("never overwrites an existing new folder", async () => {
  const home = setup();
  const id = "_x";
  mkdirSync(lib(home, legacyLibKey(id)));
  mkdirSync(lib(home, libKey(id)));
  expect((await migrateLibraryKeys(home, [id])).renamed).toEqual([]);
  expect(existsSync(lib(home, legacyLibKey(id)))).toBe(true);
});

test("skips symlinks", async () => {
  const home = setup();
  const id = "_x";
  symlinkSync(home, lib(home, legacyLibKey(id)));
  expect((await migrateLibraryKeys(home, [id])).renamed).toEqual([]);
});

test("ids sharing a legacy folder are reported, folder untouched", async () => {
  const home = setup();
  mkdirSync(lib(home, "a__b"));
  const r = await migrateLibraryKeys(home, ["a/b", "a__b"]);
  expect(r.renamed).toEqual([]);
  expect(r.collisions).toEqual([{ legacy: "a__b", ids: ["a/b", "a__b"] }]);
  expect(existsSync(lib(home, "a__b"))).toBe(true);
});
