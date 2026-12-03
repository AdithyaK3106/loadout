import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import { COMMANDS, main } from "../../../src/cli/main";
import { manifestFile } from "../../../src/core/install/install";
import { clean, sandbox } from "../../helpers/ai";

afterEach(clean);

// SIMPLIFY §4 is the build checklist: every name in its tables is registered, and nothing else is.
const section = fs.readFileSync("docs/SIMPLIFY.md", "utf8").split("## 4. Commands")[1]!.split("## 5.")[0]!;
const rows = section.split("### Migration table")[1]!.split("\n").filter((l) => l.startsWith("| "));
const cell = (group: RegExp) => rows.filter((l) => group.test(l.split("|")[2] ?? "")).flatMap((l) => [...l.split("|")[1]!.matchAll(/`([a-z-]+)`/g)].map((m) => m[1]!));

test("a registered command missing from the migration table fails the build", () => {
  // "plain `loadout`" is the empty command.
  const listed = new Set([...cell(/plumbing|dev-only|visible/).map((c) => (c === "loadout" ? "" : c)), "hook", "statusline", "ai"]);
  expect(Object.keys(COMMANDS).filter((c) => !listed.has(c))).toEqual([]);
  expect([...listed].filter((c) => !(c in COMMANDS))).toEqual([]);
});

test("deleted commands are gone", () => {
  expect(cell(/deleted/).filter((c) => c in COMMANDS)).toEqual([]);
  expect(cell(/deleted/)).toContain("add");
});

async function run(argv: string[]): Promise<{ code: number; out: string }> {
  let out = "";
  const writes = [process.stdout.write, process.stderr.write] as const;
  process.stdout.write = process.stderr.write = ((s: string) => ((out += s), true)) as typeof process.stdout.write;
  try {
    return { code: await main(argv), out };
  } finally {
    [process.stdout.write, process.stderr.write] = writes;
  }
}

test("help lists install, uninstall and plain loadout only, and an unknown command suggests nothing hidden", async () => {
  for (const argv of [["--help"], ["help"], ["frobnicate"], ["add"]]) {
    const r = await run(argv);
    expect(r.code).toBe(argv[0] === "--help" || argv[0] === "help" ? 0 : 2);
    for (const shown of ["loadout install", "loadout uninstall", "docs/DEVELOPER.md"]) expect(r.out).toContain(shown);
    for (const name of Object.keys(COMMANDS).filter((c) => c && !["install", "uninstall", "ai"].includes(c))) expect(r.out).not.toMatch(new RegExp(`loadout ${name}\\b`));
  }
});

test("plain loadout shows what is on, spend and the start check, and points to the AI", async () => {
  const s = sandbox();
  fs.mkdirSync(`${s.home}/state`, { recursive: true });
  fs.writeFileSync(manifestFile(s.home), JSON.stringify({ schema_version: 1, installed_at: "2026-12-02", changes: [] }));
  const env = { ...process.env };
  Object.assign(process.env, { LOADOUT_HOME: s.home, CLAUDE_CONFIG_DIR: s.claude });
  try {
    const r = await run([]);
    expect(r.code).toBe(0);
    for (const part of ["On:", "Spend this month: $0.00", "Check:", "set up loadout"]) expect(r.out).toContain(part);
  } finally {
    process.env = env;
  }
});

test("status --dev prints the dev-mode summary", async () => {
  const s = sandbox();
  const env = { ...process.env };
  Object.assign(process.env, { LOADOUT_HOME: s.home, CLAUDE_CONFIG_DIR: s.claude });
  try {
    const r = await run(["status", "--dev"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("No dev-mode rows yet");
    expect((await run(["status", "--bogus"])).code).toBe(2);
  } finally {
    process.env = env;
  }
});
