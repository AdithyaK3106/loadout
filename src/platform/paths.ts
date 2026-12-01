import { stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

// Injected OS: Linux tests drive the win32 branches, so helpers take an Os instead of reading process globals.
export interface Os {
  platform: NodeJS.Platform;
  env: Record<string, string | undefined>;
  homedir: string;
  cwd: string;
}

export function realOs(): Os {
  return { platform: process.platform, env: process.env, homedir: os.homedir(), cwd: process.cwd() };
}

// The host `path` must never be used for cross-OS logic; always go through this.
export function pathFor(platform: NodeJS.Platform): typeof path.win32 | typeof path.posix {
  return platform === "win32" ? path.win32 : path.posix;
}

export interface PlatformPaths {
  home: string;
  config: string;
  claude: string;
  project: string;
  bin: string;
}

// shortcut: no \\?\ long-path or UNC handling, upgrade when a user hits a path over 260 chars or a network home
export function resolvePaths(os: Os = realOs()): PlatformPaths {
  const p = pathFor(os.platform);
  // Empty or relative env values count as unset (XDG spec; else each project cwd would get its own <home>). Never shell-expanded.
  const env = (k: string): string | undefined => {
    const v = os.env[k];
    return v && p.isAbsolute(v) ? p.resolve(v) : undefined;
  };
  const win = os.platform === "win32";
  const user = (win && os.env.USERPROFILE) || os.homedir;
  const localApp = env("LOCALAPPDATA") ?? p.join(user, "AppData", "Local");
  const roaming = env("APPDATA") ?? p.join(user, "AppData", "Roaming");

  let home: string;
  let config: string;
  const override = env("LOADOUT_HOME");
  if (override) {
    home = override;
    config = p.join(home, "config");
  } else if (win) {
    home = p.join(localApp, "loadout");
    config = p.join(roaming, "loadout");
  } else if (os.platform === "darwin") {
    home = p.join(user, "Library", "Application Support", "loadout");
    config = p.join(home, "config");
  } else {
    home = p.join(env("XDG_DATA_HOME") ?? p.join(user, ".local", "share"), "loadout");
    config = p.join(env("XDG_CONFIG_HOME") ?? p.join(user, ".config"), "loadout");
  }

  return {
    home,
    config,
    claude: env("CLAUDE_CONFIG_DIR") ?? p.join(user, ".claude"),
    project: env("CLAUDE_PROJECT_DIR") ?? os.cwd,
    bin: win ? p.join(localApp, "Programs", "loadout", "loadout.exe") : p.join(user, ".local", "bin", "loadout"),
  };
}

export function samePath(a: string, b: string, os: Os = realOs()): boolean {
  const p = pathFor(os.platform);
  const fold = os.platform === "win32" || os.platform === "darwin";
  const n = (x: string) => (fold ? p.resolve(os.cwd, x).toLowerCase() : p.resolve(os.cwd, x));
  return n(a) === n(b);
}

// The project root: the nearest folder up from `start` with its own .claude folder (not the user's), else `start`.
export async function projectRoot(start: string, claude: string): Promise<string> {
  for (let d = start; ; d = path.dirname(d)) {
    const c = path.join(d, ".claude");
    if (!samePath(c, claude) && (await stat(c).then((x) => x.isDirectory(), () => false))) return d;
    if (path.dirname(d) === d) return start;
  }
}
