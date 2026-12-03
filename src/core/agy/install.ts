import { existsSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { writeFileAtomic, writeJsonAtomic } from "../../platform/fsx";
import { type Os, realOs, resolvePaths } from "../../platform/paths";
import { commandLine } from "../install/hooks";
import { copyRegistry, ensureAssets, gatewayCommand } from "../install/install";
import { registryDirFor } from "../registry/dirs";
import { loadRegistry, userItemsDir } from "../registry/load";
import { writeRegistryFiles } from "../registry/lock";
import { agySettingsFile, geminiDir, pluginDir } from "./paths";

export { pluginDir };

// Everything loadout adds to Antigravity is this one folder, so the user's hooks.json and mcp_config.json are never edited.
const MARKER = ".loadout";
const SKILL = `---
name: load
description: Route this prompt through loadout, which adds the skills that fit it.
---
Loadout adds its instructions for this prompt as a system message that starts with [loadout]. Follow them, then do the request.
If there is no such message, just do the request.
`;

// Antigravity blocks the tool when a hook fails, prints nothing or prints {}: the shell fallback answers for a broken loadout.
// `call` on Windows: `cmd /c` strips quotes from a line that starts with one.
export const hookCommand = (cmd: string, event: string, answer: string, platform: NodeJS.Platform) =>
  platform === "win32" ? `call ${cmd} hook agy ${event} || echo ${answer}` : `${cmd} hook agy ${event} || echo '${answer}'`;

export async function installAgy(o: { os?: Os; gateway?: { command: string; args: string[] }; statusline?: boolean; log?: (l: string) => void } = {}): Promise<void> {
  const os = o.os ?? realOs();
  const say = o.log ?? (() => {});
  const { home } = resolvePaths(os);
  const dir = pluginDir(os);
  if (!existsSync(geminiDir(os))) throw new Error(`Antigravity was not found (${geminiDir(os)} does not exist): run agy once, then try again`);
  if (existsSync(dir) && !existsSync(join(dir, MARKER))) throw new Error(`${dir} exists and was not made by loadout: nothing was changed`);

  await mkdir(home, { recursive: true, mode: 0o700 });
  await copyRegistry(await ensureAssets(os, home), home);
  await writeRegistryFiles(home, await loadRegistry(registryDirFor(os, home), userItemsDir(home)));

  const g = o.gateway ?? gatewayCommand();
  const cmd = commandLine([g.command, ...g.args.filter((a) => a !== "gateway")], os.platform);
  const env: Record<string, string> = {};
  for (const k of ["LOADOUT_HOME", "LOADOUT_GEMINI_DIR"]) if (os.env[k]) env[k] = os.env[k]!;
  await mkdir(join(dir, "skills", "load"), { recursive: true });
  // A reinstall keeps the statusline line, so uninstall still knows what to remove.
  const kept = /^statusline: .*$/m.exec(await readFile(join(dir, MARKER), "utf8").catch(() => ""))?.[0];
  await writeFileAtomic(join(dir, MARKER), `made by loadout install --agent antigravity\n${kept ? `${kept}\n` : ""}`);
  await writeJsonAtomic(join(dir, "plugin.json"), { name: "loadout" });
  await writeFileAtomic(join(dir, "skills", "load", "SKILL.md"), SKILL);
  await writeJsonAtomic(join(dir, "hooks.json"), {
    loadout: {
      PreInvocation: [{ type: "command", command: hookCommand(cmd, "pre-invocation", "{}", os.platform), timeout: 60 }],
      PreToolUse: [{ matcher: "call_mcp_tool", hooks: [{ type: "command", command: hookCommand(cmd, "pre-tool", '{"decision":"allow"}', os.platform), timeout: 15 }] }],
    },
  });
  await writeJsonAtomic(join(dir, "mcp_config.json"), { mcpServers: { loadout: { command: g.command, args: [...g.args, "--agent", "antigravity"], env } } });
  say(`wrote the loadout plugin to ${dir}`);
  if (o.statusline) await setStatusline(os, cmd, dir, say);
  say('done. Restart agy, then start a prompt with /load. Add-on content comes from "loadout library sync".');
}

type Json = Record<string, unknown>;
// undefined: no such file. A file that exists but is not plain JSON throws, so it is never overwritten.
const readJson = async (f: string): Promise<Json | undefined> => {
  const t = await readFile(f, "utf8").catch(() => undefined);
  if (t === undefined) return undefined;
  try {
    return JSON.parse(t.replace(/^\uFEFF/, "")) as Json;
  } catch {
    throw new Error(`${f} is not plain JSON (comments or a trailing comma?): the status line was not set`);
  }
};

// Only settings.json's own statusLine key, only when the user has none, and only because they asked (--statusline).
async function setStatusline(os: Os, cmd: string, dir: string, say: (l: string) => void): Promise<void> {
  const file = agySettingsFile(os);
  const s = (await readJson(file)) ?? {};
  const ours = `${cmd} statusline --agent antigravity`;
  const cur = s.statusLine as { command?: string } | undefined;
  const before = /^statusline: (.*)$/m.exec(await readFile(join(dir, MARKER), "utf8"))?.[1];
  if (cur && cur.command !== ours && cur.command !== before) return say("kept your status line: loadout's was not added");
  await mkdir(dirname(file), { recursive: true });
  await writeJsonAtomic(file, { ...s, statusLine: { type: "command", command: ours, enabled: true, stack_with_default: true } });
  await writeFileAtomic(join(dir, MARKER), `made by loadout install --agent antigravity\nstatusline: ${ours}\n`);
  say("set the Antigravity status line");
}

export async function uninstallAgy(o: { os?: Os } = {}): Promise<boolean> {
  const os = o.os ?? realOs();
  const dir = pluginDir(os);
  if (!existsSync(join(dir, MARKER))) return false;
  const ours = /^statusline: (.*)$/m.exec(await readFile(join(dir, MARKER), "utf8"))?.[1];
  const file = agySettingsFile(os);
  const s = ours ? await readJson(file).catch(() => undefined) : undefined; // an unreadable settings.json must not block the removal
  if (s && (s.statusLine as { command?: string } | undefined)?.command === ours) {
    const { statusLine: _drop, ...rest } = s;
    await writeJsonAtomic(file, rest);
  }
  await rm(dir, { recursive: true, force: true });
  return true;
}
