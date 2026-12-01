import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { consoleState, envDump, readHookOut } from "../../spikes/probe/hook";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe("envDump", () => {
  test("filters by prefix and redacts secret names", () => {
    const env = { CLAUDE_CODE_ENTRYPOINT: "cli", CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-x", CLAUDE_CODE_MESSAGING_TOKEN: "abc", HOME: "/h", TERM: "xterm" };
    expect(envDump(env, ["CLAUDE", "TERM"])).toEqual({
      CLAUDE_CODE_ENTRYPOINT: "cli",
      CLAUDE_CODE_OAUTH_TOKEN: "<redacted>",
      CLAUDE_CODE_MESSAGING_TOKEN: "<redacted>",
      TERM: "xterm",
    });
  });
  test("redacts KEY SECRET AUTH PASS CRED any case; skips undefined", () => {
    const env = { A_key: "1", A_SECRET: "1", A_auth: "1", A_Pass: "1", A_CRED: "1", A_OK: "1", A_UNDEF: undefined };
    expect(envDump(env, ["A_"])).toEqual({ A_key: "<redacted>", A_SECRET: "<redacted>", A_auth: "<redacted>", A_Pass: "<redacted>", A_CRED: "<redacted>", A_OK: "1" });
  });
  test("redacts sk-ant- value under harmless name", () => {
    expect(envDump({ A_NAME: "sk-ant-abc" }, ["A_"])).toEqual({ A_NAME: "<redacted>" });
    expect(envDump({ A_HDR: "Authorization: Bearer sk-ant-abc" }, ["A_"])).toEqual({ A_HDR: "<redacted>" });
  });
  test("empty prefixes gives empty", () => {
    expect(envDump({ A: "1" }, [])).toEqual({});
  });
});

test("readHookOut", async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "hookout-"));
  dirs.push(d);
  expect(await readHookOut(d, "Stop")).toBeUndefined();
  fs.writeFileSync(path.join(d, "hook-out.Stop.json"), '{"a": 1}\n');
  expect(await readHookOut(d, "Stop")).toBe('{"a": 1}\n');
});

test("consoleState is undefined off win32", async () => {
  if (process.platform !== "win32") expect(await consoleState()).toBeUndefined();
});
