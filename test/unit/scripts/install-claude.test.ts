import { expect, test } from "bun:test";
import { CLAUDE_CODE_PIN } from "../../spikes/harness/sandbox";
import { CLAUDE_CODE_VERSION, pinnedKey, verifySha } from "../../../scripts/install-claude";

test("pinnedKey", () => {
  expect(pinnedKey("darwin", "arm64")).toBe("darwin-arm64");
  expect(pinnedKey("win32", "x64")).toBe("win32-x64");
  expect(pinnedKey("linux", "x64")).toBe("linux-x64");
  expect(() => pinnedKey("darwin", "x64")).toThrow("no pinned Claude Code build");
  expect(() => pinnedKey("linux", "arm64")).toThrow("no pinned Claude Code build");
});

test("verifySha", () => {
  const bytes = new TextEncoder().encode("hello");
  expect(() => verifySha(bytes, "linux-x64")).toThrow("sha256 mismatch");
  const h = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
  expect(() => verifySha(bytes, "linux-x64", { "linux-x64": h })).not.toThrow();
});

test("version matches pin", () => expect(CLAUDE_CODE_VERSION).toBe(CLAUDE_CODE_PIN));
