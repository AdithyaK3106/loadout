import { afterEach, expect, test } from "bun:test";
import { main, VERSION } from "../../../src/cli/main";

const real = { out: process.stdout.write, err: process.stderr.write };
afterEach(() => { process.stdout.write = real.out; process.stderr.write = real.err; });
async function run(argv: string[]) {
  let out = "";
  let err = "";
  process.stdout.write = ((s: string) => ((out += s), true)) as typeof process.stdout.write;
  process.stderr.write = ((s: string) => ((err += s), true)) as typeof process.stderr.write;
  const code = await main(argv);
  return { code, out, err };
}

test("version prints the baked-in version", async () => {
  expect(await run(["version"])).toEqual({ code: 0, out: `loadout ${VERSION}\n`, err: "" });
});

test("gc refuses anything but --dry-run, before it touches a thing", async () => {
  const r = await run(["gc", "--force"]);
  expect(r).toEqual({ code: 2, out: "", err: "usage: loadout gc [--dry-run]\n" });
});

test("registry and library with no subcommand fail with a usage, not a crash", async () => {
  expect((await run(["registry"])).code).not.toBe(0);
  expect((await run(["library"])).code).not.toBe(0);
});
