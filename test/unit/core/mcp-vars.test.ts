import { expect, test } from "bun:test";
import { expandMcp, lspOf, projectData } from "../../../src/core/mcp";

const base = { delivery: "proxy" as const, transport: "stdio" as const, command: "x", secrets: [], risk: "read" as const };

test("DOGFOOD #64: placeholders expand per project; a prepare that needs an unknown language is skipped", () => {
  const vars = { project_dir: "/p/a", project_data: projectData("/h", "/p/a"), lsp: lspOf(["node"]) };
  expect(vars.lsp).toBe("typescript");
  expect(lspOf(["python", "node"])).toBe("python");
  expect(lspOf([])).toBeUndefined();
  expect(projectData("/h", "/p/a")).not.toBe(projectData("/h", "/p/b"));
  const m = expandMcp({ ...base, args: ["--project", "${project_dir}"], env: { F: "${project_data}/m.jsonl" }, prepare: { args: ["--language", "${lsp}"], unless: ".s" } }, vars);
  expect(m.args).toEqual(["--project", "/p/a"]);
  expect(m.env.F).toBe(`${vars.project_data}/m.jsonl`);
  expect(m.prepare?.args).toEqual(["--language", "typescript"]);
  expect(expandMcp({ ...base, args: [], env: {}, prepare: { args: ["--language", "${lsp}"], unless: ".s" } }, { ...vars, lsp: undefined }).prepare).toBeUndefined();
});

test("A10: prepare.unless is expanded too, and skipped when it needs an unknown language", () => {
  const m = { ...base, args: [], env: {}, prepare: { args: ["x"], unless: ".cache/${lsp}" } };
  expect(expandMcp(m, { project_dir: "/p", project_data: "/d", lsp: "python" }).prepare?.unless).toBe(".cache/python");
  expect(expandMcp(m, { project_dir: "/p", project_data: "/d" }).prepare).toBeUndefined();
});
