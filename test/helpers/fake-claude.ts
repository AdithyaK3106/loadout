import type { Run } from "../../src/core/install/install";

// A stand-in for the claude CLI that remembers MCP registrations.
export function fakeClaude(version = "2.1.323") {
  const mcp = new Map<string, { command?: string; args?: string[] }>();
  const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
  const no = { code: 1, stdout: "", stderr: "unknown" };
  const run: Run = async (args) => {
    if (args[0] === "--version") return ok(`${version} (Claude Code)\n`);
    if (args[0] === "mcp" && args[1] === "add-json") return mcp.set(args[4]!, JSON.parse(args[5]!)), ok();
    if (args[0] === "mcp" && args[1] === "remove") return mcp.delete(args[4]!) ? ok() : no;
    if (args[0] === "mcp" && args[1] === "get") {
      const s = mcp.get(args[2]!);
      return s ? ok(`loadout:\n  Command: ${s.command}\n  Args: ${(s.args ?? []).join(" ")}\n`) : no;
    }
    return no;
  };
  return { run, mcp };
}
