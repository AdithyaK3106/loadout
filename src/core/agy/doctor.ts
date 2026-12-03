import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Os } from "../../platform/paths";
import type { Check } from "../install/doctor";
import { pluginDir } from "./paths";

const FIX = "run: loadout install --agent antigravity";

// Only when the plugin is there. Read-only.
export async function doctorAgy(os: Os): Promise<Check[]> {
  const dir = pluginDir(os);
  if (!existsSync(join(dir, ".loadout"))) return [];
  const out: Check[] = [{ name: "antigravity plugin", status: "ok", detail: dir }];
  try {
    const hooks = JSON.parse(await readFile(join(dir, "hooks.json"), "utf8")) as { loadout?: { PreInvocation?: { command: string }[] } };
    const cmd = hooks.loadout?.PreInvocation?.[0]?.command ?? "";
    // The binary is the first word of the command, quoted when it has spaces.
    const exe = /^(?:call )?(?:"([^"]+)"|'([^']+)'|(\S+))/.exec(cmd);
    const path = exe?.[1] ?? exe?.[2] ?? exe?.[3] ?? "";
    // `bun run main.ts` for a run from source: the program is bun itself.
    out.push(path && existsSync(path) ? { name: "antigravity hooks", status: "ok", detail: path } : { name: "antigravity hooks", status: "fail", detail: `the hooks call ${path || "nothing"}, which does not exist (agy runs a fallback, so nothing breaks, but /load does nothing)`, fix: FIX });
  } catch (e) {
    out.push({ name: "antigravity hooks", status: "fail", detail: `hooks.json is not readable: ${e instanceof Error ? e.message : e}`, fix: FIX });
  }
  if (!Bun.which("agy", { PATH: os.env.PATH })) out.push({ name: "agy", status: "warn", detail: "agy is not on PATH", fix: "install Antigravity CLI (agy)" });
  return out;
}
