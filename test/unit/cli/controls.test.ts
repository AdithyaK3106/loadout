import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { controlsCmd } from "../../../src/cli/controls";
import { readControls } from "../../../src/core/controls";
import { statusline } from "../../../src/core/statusline";
import { realOs } from "../../../src/platform/paths";

let home = "";
let out: ReturnType<typeof spyOn>;
let err: ReturnType<typeof spyOn>;
const prev = process.env.LOADOUT_HOME;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "cli-ctl-"));
  process.env.LOADOUT_HOME = home;
  out = spyOn(process.stdout, "write").mockImplementation(() => true);
  err = spyOn(process.stderr, "write").mockImplementation(() => true);
});
afterEach(() => {
  out.mockRestore();
  err.mockRestore();
  if (prev === undefined) delete process.env.LOADOUT_HOME;
  else process.env.LOADOUT_HOME = prev;
  fs.rmSync(home, { recursive: true, force: true });
});

test("off, on, pin, unpin, trust, untrust", async () => {
  expect(await controlsCmd("off", ["--project"])).toBe(0);
  const dir = process.cwd();
  expect((await readControls(home)).off.projects).toEqual([dir]);
  expect(await controlsCmd("on", ["--project"])).toBe(0);
  expect((await readControls(home)).off.projects).toEqual([]);
  expect(await controlsCmd("pin", ["ponytail"])).toBe(0);
  expect((await readControls(home)).pins.global).toEqual(["ponytail"]);
  expect(await controlsCmd("unpin", ["ponytail"])).toBe(0);
  expect(await controlsCmd("trust", ["a/b"])).toBe(0);
  expect((await readControls(home)).trusted).toEqual(["a/b"]);
  expect(await controlsCmd("untrust", ["a/b"])).toBe(0);
});

test("bad input is a usage error and changes nothing", async () => {
  expect(await controlsCmd("pin", [])).toBe(2);
  expect(await controlsCmd("pin", ["../etc"])).toBe(2);
  expect(await controlsCmd("trust", ["a/b", "--project"])).toBe(2);
  expect(await controlsCmd("off", ["extra"])).toBe(2);
  expect((await readControls(home)).pins.global).toEqual([]);
});

test("the status line says lo off", async () => {
  await controlsCmd("off", []);
  expect(await statusline([], JSON.stringify({ session_id: "sess-00000000" }), { ...realOs(), env: { ...process.env, LOADOUT_HOME: home } })).toBe("lo off");
});
