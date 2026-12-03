import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { type Os, pathFor, resolvePaths } from "../../platform/paths";

// Antigravity's own folder. LOADOUT_GEMINI_DIR is for tests and unusual installs.
export function geminiDir(os: Os): string {
  const p = pathFor(os.platform);
  const v = os.env.LOADOUT_GEMINI_DIR;
  return v && p.isAbsolute(v) ? p.resolve(v) : p.join((os.platform === "win32" && os.env.USERPROFILE) || os.homedir, ".gemini");
}

export const pluginDir = (os: Os) => join(geminiDir(os), "config", "plugins", "loadout");
export const stateDir = (os: Os) => join(resolvePaths(os).home, "state", "agy");
export const projectKey = (project: string) => createHash("sha256").update(resolve(project)).digest("hex").slice(0, 16);
export const agySettingsFile = (os: Os) => join(geminiDir(os), "antigravity-cli", "settings.json");
