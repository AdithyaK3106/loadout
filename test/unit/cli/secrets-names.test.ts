import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { secretsCmd } from "../../../src/cli/secrets";

test("parallel secrets set calls all keep their names in the list", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "secret-names-"));
  const prev = process.env.LOADOUT_HOME;
  process.env.LOADOUT_HOME = home;
  const w = process.stdout.write;
  process.stdout.write = (() => true) as typeof process.stdout.write;
  try {
    const be = () => ({ name: "file" as const, get: async () => undefined, set: async () => {}, delete: async () => {} });
    const keys = ["KEY_A", "KEY_B", "KEY_C", "KEY_D", "KEY_E", "KEY_F"];
    const codes = await Promise.all(keys.map((k) => secretsCmd(["set", k], be, async () => "v")));
    expect(codes).toEqual(keys.map(() => 0));
    expect(JSON.parse(fs.readFileSync(path.join(home, "state", "secret-names.json"), "utf8"))).toEqual(keys);
  } finally {
    process.stdout.write = w;
    if (prev === undefined) delete process.env.LOADOUT_HOME;
    else process.env.LOADOUT_HOME = prev;
    fs.rmSync(home, { recursive: true, force: true });
  }
});
