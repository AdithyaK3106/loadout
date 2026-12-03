import { expect, test } from "bun:test";
import { commandSkills } from "../../../src/core/install/commands";

const skills = commandSkills("/opt/lo ad/loadout");
const by = (n: string) => skills.find((s) => s.name === n)!;

test("every command is user-only, named after its heading and has a description", () => {
  expect(skills.map((s) => s.name)).toEqual(["loadout-status", "loadout-why", "loadout-off", "loadout-on"]);
  for (const s of skills) {
    expect(s.text.startsWith(`---\nname: ${s.name}\ndescription: `)).toBe(true);
    expect(s.text).toContain("\ndisable-model-invocation: true\n");
  }
});

test("only the status and why commands pre-approve a tool; the ones that run a command line ask first", () => {
  expect(by("loadout-status").text).toContain("allowed-tools: mcp__loadout__loadout_status\n");
  expect(by("loadout-why").text).toContain("allowed-tools: mcp__loadout__loadout_why\n");
  for (const n of ["loadout-off", "loadout-on"]) expect(by(n).text).not.toContain("allowed-tools");
});

test("the command line is embedded as given", () => {
  expect(by("loadout-off").text).toContain("/opt/lo ad/loadout off --project");
  expect(by("loadout-on").text).toContain("/opt/lo ad/loadout on --project");
});
