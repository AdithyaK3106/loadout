import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { claudeJson } from "../../../src/core/claude";
import { realOs } from "../../../src/platform/paths";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "claude-")); dirs.push(d); return d; };
// A stand-in for `claude`: logs its arguments, stdin and the env names it received, then runs <body>.
function fake(body: string, d = tmp()) {
  const f = path.join(d, "claude");
  fs.writeFileSync(f, `#!/bin/sh\nprintf '%s\\n' "$@" > ${d}/args\ncat > ${d}/in\nenv > ${d}/env\n${body}\n`, { mode: 0o755 });
  return { bin: f, d };
}
const ask = (bin: string, env: Record<string, string> = {}, o: object = {}) => claudeJson<{ ok: boolean }>("the input", { type: "object" }, { os: { ...realOs(), env: { PATH: process.env.PATH, HOME: "/h", SECRET_TOKEN: "no", ...env } }, bin, model: "haiku", budgetUsd: 0.05, ...o });
const skip = process.platform === "win32";

test.skipIf(skip)("a structured answer comes back with its cost; the prompt goes on stdin, flags keep claude small", async () => {
  const { bin, d } = fake(`echo '{"structured_output":{"ok":true},"total_cost_usd":0.01}'`);
  expect(await ask(bin)).toEqual({ value: { ok: true }, costUsd: 0.01 });
  expect(fs.readFileSync(`${d}/in`, "utf8")).toBe("the input");
  const args = fs.readFileSync(`${d}/args`, "utf8");
  for (const a of ["-p", "--strict-mcp-config", "--no-session-persistence", "--model\nhaiku", "--max-budget-usd\n0.05", "--json-schema"]) expect(args, a).toContain(a);
});

test.skipIf(skip)("only provider and login variables reach claude; another provider drops the model alias", async () => {
  const { bin, d } = fake(`echo '{"structured_output":{"ok":true}}'`);
  await ask(bin, { ANTHROPIC_API_KEY: "k", CLAUDE_CODE_USE_BEDROCK: "1" });
  const env = fs.readFileSync(`${d}/env`, "utf8");
  expect(env).toContain("ANTHROPIC_API_KEY=k");
  expect(env).not.toContain("SECRET_TOKEN");
  expect(fs.readFileSync(`${d}/args`, "utf8")).not.toContain("--model");
});

test.skipIf(skip)("every failure is a why: error flag, no structured output, not json, timeout, no binary", async () => {
  expect(await ask(fake(`echo '{"is_error":true,"structured_output":{"ok":true},"result":"boom"}'`).bin)).toEqual({ why: expect.stringContaining("boom") });
  expect(await ask(fake(`echo '{"result":"hi"}'`).bin)).toEqual({ why: expect.stringContaining("no structured answer") });
  expect(await ask(fake(`echo 'plain text'`).bin)).toEqual({ why: expect.stringContaining("not json") });
  expect(await ask(fake("sleep 30").bin, {}, { timeoutMs: 300 })).toEqual({ why: "timed out" });
  expect(await ask("/no/such/claude")).toEqual({ why: expect.any(String) });
});
