import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { detectProject } from "../../../src/core/detect";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const proj = (files: Record<string, string>) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "det-"));
  dirs.push(d);
  for (const [f, c] of Object.entries(files)) fs.writeFileSync(path.join(d, f), c);
  return d;
};

test("empty dir", () => expect(detectProject(proj({}))).toEqual({ git_repo: false, stack: [], test_cmds: [], build_cmds: [] }));
test("node + bun + react", () => {
  const i = detectProject(proj({ "package.json": JSON.stringify({ dependencies: { react: "1" }, devDependencies: { typescript: "5" }, scripts: { test: "x", build: "y" } }), "bun.lock": "" }));
  expect(i.stack).toEqual(["node", "react", "typescript"]);
  expect(i.test_cmds).toEqual(["bun run test"]);
  expect(i.build_cmds).toEqual(["bun run build"]);
  expect(i.test_runner).toBe("bun test");
});
test("broken package.json does not throw", () => expect(detectProject(proj({ "package.json": "{nope" })).stack).toEqual(["node"]));
test("python with pytest, rust, go", () => {
  expect(detectProject(proj({ "pyproject.toml": "[tool.pytest]" }))).toMatchObject({ stack: ["python"], test_runner: "pytest" });
  expect(detectProject(proj({ "Cargo.toml": "" }))).toMatchObject({ stack: ["rust"], test_runner: "cargo test" });
  expect(detectProject(proj({ "go.mod": "" }))).toMatchObject({ stack: ["go"], test_cmds: ["go test ./..."] });
});
test("git repo", () => {
  const d = proj({});
  fs.mkdirSync(path.join(d, ".git"));
  expect(detectProject(d).git_repo).toBe(true);
});
test("missing dir does not throw", () => expect(detectProject("/no/such/dir/x").stack).toEqual([]));
