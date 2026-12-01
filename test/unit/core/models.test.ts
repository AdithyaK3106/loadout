import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { availableModel, fingerprint, isModelError, markUnavailable } from "../../../src/core/models";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const home = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "mdl-")); dirs.push(d); return d; };
const T = 1_000_000;

test("the S17 error text is recognised, other errors are not", () => {
  expect(isModelError("Agent terminated early due to an API error: There's an issue with the selected model (claude-opus-0-0). It may not exist or you may not have access to it. (error type model_not_found, HTTP 404)")).toBe(true);
  expect(isModelError("rate limited, try again")).toBe(false);
});

test("fallback goes opus to sonnet to haiku, never below haiku, and expires after 7 days", async () => {
  const h = home();
  expect(await availableModel(h, "fp", "opus", T)).toEqual({ model: "opus", changed: false });
  await markUnavailable(h, "fp", "opus", T);
  expect(await availableModel(h, "fp", "opus", T + 1)).toEqual({ model: "sonnet", changed: true });
  await markUnavailable(h, "fp", "sonnet", T);
  expect(await availableModel(h, "fp", "opus", T + 1)).toEqual({ model: "haiku", changed: true });
  await markUnavailable(h, "fp", "haiku", T);
  expect((await availableModel(h, "fp", "opus", T + 1)).model).toBe("haiku");
  expect(await availableModel(h, "fp", "opus", T + 8 * 86_400_000)).toEqual({ model: "opus", changed: false });
});

test("availability is per provider setup; unknown names are ignored", async () => {
  const h = home();
  await markUnavailable(h, "a", "opus", T);
  await markUnavailable(h, "a", "claude-opus-0-0", T);
  expect((await availableModel(h, "b", "opus", T + 1)).changed).toBe(false);
  expect(fingerprint({ ANTHROPIC_BASE_URL: "x" })).not.toBe(fingerprint({ CLAUDE_CODE_USE_BEDROCK: "1" }));
  expect(fingerprint({})).toBe(fingerprint({ UNRELATED: "1" }));
});
