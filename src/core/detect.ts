import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface ProjectInfo { git_repo: boolean; stack: string[]; test_runner?: string; test_cmds: string[]; build_cmds: string[] }

const read = (dir: string, f: string): string | undefined => {
  try {
    return readFileSync(join(dir, f), "utf8").slice(0, 1_048_576);
  } catch {
    return undefined;
  }
};

// .git here or in any parent folder.
function inGit(dir: string): boolean {
  for (let d = dir, i = 0; i < 40; i++) {
    if (existsSync(join(d, ".git"))) return true;
    const up = dirname(d);
    if (up === d) return false;
    d = up;
  }
  return false;
}

// Cheap, read-only guess from manifests (ARCH §9.11). Never throws.
export function detectProject(dir: string): ProjectInfo {
  const stack = new Set<string>();
  const info: ProjectInfo = { git_repo: inGit(dir), stack: [], test_cmds: [], build_cmds: [] };
  const pkg = read(dir, "package.json");
  if (pkg !== undefined) {
    stack.add("node");
    try {
      const j = JSON.parse(pkg) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string>; scripts?: Record<string, string> };
      const deps = { ...j.dependencies, ...j.devDependencies };
      for (const [dep, name] of [["react", "react"], ["next", "next"], ["vue", "vue"], ["svelte", "svelte"], ["express", "express"], ["typescript", "typescript"], ["vitest", "vitest"], ["jest", "jest"]] as const) if (dep in deps) stack.add(name);
      const bun = existsSync(join(dir, "bun.lock")) || existsSync(join(dir, "bun.lockb"));
      const run = bun ? "bun run" : "npm run";
      if (j.scripts?.test) info.test_cmds.push(`${run} test`);
      if (j.scripts?.build) info.build_cmds.push(`${run} build`);
      info.test_runner = "vitest" in deps ? "vitest" : "jest" in deps ? "jest" : bun ? "bun test" : j.scripts?.test ? "npm test" : undefined;
    } catch {}
  }
  if (existsSync(join(dir, "tsconfig.json"))) stack.add("typescript");
  const py = read(dir, "pyproject.toml") ?? read(dir, "requirements.txt") ?? read(dir, "setup.py");
  if (py !== undefined) {
    stack.add("python");
    if (/pytest/i.test(py)) (info.test_runner ??= "pytest"), info.test_cmds.push("pytest");
  }
  if (existsSync(join(dir, "Cargo.toml"))) (stack.add("rust"), (info.test_runner ??= "cargo test"), info.test_cmds.push("cargo test"), info.build_cmds.push("cargo build"));
  if (existsSync(join(dir, "go.mod"))) (stack.add("go"), (info.test_runner ??= "go test"), info.test_cmds.push("go test ./..."), info.build_cmds.push("go build ./..."));
  if (existsSync(join(dir, "pom.xml")) || existsSync(join(dir, "build.gradle")) || existsSync(join(dir, "build.gradle.kts"))) stack.add("java");
  info.stack = [...stack];
  return info;
}
