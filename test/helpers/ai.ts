import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { aiCmd, type AiDeps } from "../../src/cli/ai";
import { type Os, realOs } from "../../src/platform/paths";

export const dirs: string[] = [];
export const clean = () => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); };

export function sandbox(): { d: string; home: string; claude: string; os: Os } {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "lo-ai-")));
  dirs.push(d);
  const home = path.join(d, "home");
  const claude = path.join(d, "claude");
  fs.mkdirSync(path.join(home, "registry"), { recursive: true });
  fs.mkdirSync(claude);
  fs.cpSync("registry/items", path.join(home, "registry", "items"), { recursive: true });
  return { d, home, claude, os: { ...realOs(), env: { ...process.env, LOADOUT_HOME: home, LOADOUT_GEMINI_DIR: path.join(d, "none"), CLAUDE_CONFIG_DIR: claude, CLAUDE_PROJECT_DIR: d, LOADOUT_TARBALL_BASE: "http://127.0.0.1:9" }, cwd: d } };
}

export interface Reply { code: number; out: string; ok: boolean; verb: string; data: any; error: { code: string; message: string; hint: string } }

// Runs `loadout ai <args>` and parses the one JSON object it printed.
export async function ai(args: string[], o: Os, deps: AiDeps = {}): Promise<Reply> {
  let out = "";
  const w = process.stdout.write;
  process.stdout.write = ((s: string) => ((out += s), true)) as typeof process.stdout.write;
  let code: number;
  try {
    code = await aiCmd(args, o, { run: async () => ({ code: 0, stdout: "2.1.300 (Claude Code)", stderr: "" }), ...deps });
  } finally {
    process.stdout.write = w;
  }
  if (out.trim().split("\n").length !== 1) throw new Error(`not exactly one line of JSON: ${out}`);
  return { code, out, ...JSON.parse(out) };
}
