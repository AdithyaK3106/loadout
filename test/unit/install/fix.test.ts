import { expect, test } from "bun:test";
import { repairs } from "../../../src/core/install/fix";

const c = (name: string, status: "ok" | "warn" | "fail", fix?: string) => ({ name, status, detail: "", ...(fix ? { fix } : {}) });

test("doctor --fix repairs loadout's own files in install order and leaves the rest to the user", () => {
  const r = repairs([
    c("library", "warn", "run: loadout library sync"),
    c("hooks", "fail", "run: loadout install"),
    c("token", "fail", "run: loadout install (rotates and rewrites the token)"),
    c("registry lock", "warn", "run: loadout registry build"),
    c("data folder", "fail", "run: chmod go-w /x"),
    c("migrated plugins", "warn", "switch them off in your claude.ai plugin settings"),
    c("claude code", "fail"),
    c("agy", "fail", "run: loadout install --agent antigravity"),
    c("fine", "ok", "run: loadout install"),
  ]);
  expect(r.todo).toEqual(["install", "install antigravity", "library sync", "registry build", "chmod"]);
  expect(r.manual.map((x) => x.name)).toEqual(["migrated plugins", "claude code"]);
});
