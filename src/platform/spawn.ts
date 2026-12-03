// Adapted from cross-spawn 7.0.6 lib/util/escape.js and lib/parse.js (MIT, (c) 2018 Made With MOXY Lda). https://github.com/moxystudio/node-cross-spawn
// Deviation: cross-spawn 7.0.6's ReDoS fix drops backslashes before a quote or the end; lookbehind below keeps the original output in linear time.
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { setTimeout as sleepMs } from "node:timers/promises";
import { pathFor, realOs, type Os } from "./paths";

const META = /([()\][%!^"`<>&|;, *?])/g;

export function escapeCommand(s: string): string {
  return s.replace(META, "^$1");
}

export function escapeArgument(arg: string, doubleEscape: boolean): string {
  let a = arg
    .replace(/(?<!\\)(\\*)"/g, '$1$1\\"')
    .replace(/(?<!\\)(\\*)$/, "$1$1");
  a = escapeCommand(`"${a}"`);
  return doubleEscape ? escapeCommand(a) : a;
}

// TMP and TMPDIR are the Windows and POSIX names for the temp folder ARCH calls TEMP.
const BASE_ENV = new Set([
  "PATH", "HOME", "USERPROFILE", "SYSTEMROOT", "TEMP", "TMP", "TMPDIR", "LANG",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY",
]);
// Assumption A2 (approved 2026-11-13, ARCH §4.5): cmd.exe shims fail without these
const WIN32_SHIM_ENV = new Set(["PATHEXT", "COMSPEC", "WINDIR"]);

export function reducedEnv(
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform,
  extra: Record<string, string> = {},
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    const u = k.toUpperCase();
    if (BASE_ENV.has(u) || u.startsWith("LC_") || (platform === "win32" && WIN32_SHIM_ENV.has(u))) out[k] = v;
  }
  return { ...out, ...extra };
}

function getEnv(env: Record<string, string | undefined>, name: string, platform: NodeJS.Platform): string | undefined {
  if (platform !== "win32") return env[name];
  const key = Object.keys(env).find((k) => k.toUpperCase() === name.toUpperCase());
  return key === undefined ? undefined : env[key];
}

// Bare names fall through to the runtime's own lookup, which searches the cwd first on Windows (libuv), so system tools get absolute paths.
export const system32 = (env: Os["env"], exe: string) =>
  pathFor("win32").join(getEnv(env, "SystemRoot", "win32") || "C:\\Windows", "System32", exe);

function defaultIsExec(p: string): boolean {
  try {
    accessSync(p, constants.X_OK);
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

// Standard Windows search order: PATH folders in order, PATHEXT order inside a folder, never the cwd.
function resolveCommand(command: string, os: Os, isExec: (p: string) => boolean): string | undefined {
  const win = os.platform === "win32";
  const p = pathFor(os.platform);
  let exts = [""];
  if (win) {
    exts = (getEnv(os.env, "PATHEXT", "win32") || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean);
    if (p.extname(command) !== "") exts = ["", ...exts];
  }
  const hasSep = win ? /[\\/]/.test(command) : command.includes("/");
  const bases = hasSep
    ? [p.resolve(os.cwd, command)]
    : (getEnv(os.env, "PATH", os.platform) ?? "")
        .split(win ? ";" : ":")
        .filter(Boolean)
        .map((d) => p.join(win ? d.replace(/^"(.*)"$/, "$1") : d, command));
  for (const base of bases) for (const e of exts) if (isExec(base + e)) return base + e;
  return undefined;
}

export function buildSpawn(
  command: string,
  args: string[],
  os: Os,
  extraEnv: Record<string, string> = {},
  isExec: (p: string) => boolean = defaultIsExec,
): { file: string; args: string[]; options: SpawnOptions } {
  const options: SpawnOptions = {
    cwd: os.cwd, // the folder relative commands were resolved against
    env: reducedEnv(os.env, os.platform, extraEnv),
    windowsHide: true,
    ...(os.platform === "win32" ? {} : { detached: true }), // POSIX process group for tree kill
  };
  const found = resolveCommand(command, os, isExec);
  // Fail closed (thrown synchronously): handing the runtime a bare name lets it search the cwd on Windows.
  if (found === undefined) throw Object.assign(new Error(`spawn ${command} ENOENT`), { code: "ENOENT", path: command });
  if (os.platform !== "win32" || /\.(com|exe)$/i.test(found)) return { file: found, args, options };
  // shortcut: no shebang detection on win32, add it if a registry item ships an extensionless script
  // Deviation from cross-spawn: every batch file that forwards %* (npx.cmd, uvx.cmd, cmd-shims) re-parses its arguments, not only node_modules\.bin shims.
  const dbl = /\.(cmd|bat)$/i.test(found);
  if (args.some((a) => /[\r\n]/.test(a))) throw new Error(`cmd.exe cannot pass a newline in an argument to ${found}`);
  const line = [escapeCommand(pathFor("win32").normalize(found)), ...args.map((a) => escapeArgument(a, dbl))].join(" ");
  return {
    file: getEnv(os.env, "ComSpec", "win32") || system32(os.env, "cmd.exe"),
    args: ["/d", "/s", "/c", `"${line}"`],
    options: { ...options, windowsVerbatimArguments: true },
  };
}

export function startProcess(
  command: string,
  args: string[],
  opts: { os?: Os; env?: Record<string, string> } = {},
): ChildProcess {
  const s = buildSpawn(command, args, opts.os ?? realOs(), opts.env);
  return spawn(s.file, s.args, s.options);
}

export interface KillDeps {
  kill: (pid: number, signal: NodeJS.Signals | 0) => void;
  run: (file: string, args: string[]) => Promise<number>;
  sleep: (ms: number) => Promise<void>;
}

export const killDeps: KillDeps = {
  kill: (pid, sig) => {
    process.kill(pid, sig);
  },
  run: (file, args) =>
    new Promise((resolve, reject) => {
      const c = spawn(file, args, { windowsHide: true, stdio: "ignore" });
      c.on("error", reject);
      c.on("close", (code) => resolve(code ?? 1));
    }),
  sleep: (ms) => sleepMs(ms),
};

const isEsrch = (e: unknown) => (e as { code?: string }).code === "ESRCH";

export async function killTree(pid: number, os: Pick<Os, "platform" | "env"> = realOs(), deps: KillDeps = killDeps): Promise<void> {
  // pid 0 or 1 would become kill(0)/kill(-1): the caller's own group or every process the user owns.
  if (!Number.isInteger(pid) || pid <= 1) throw new Error(`killTree: invalid pid ${pid}`);
  if (os.platform === "win32") {
    const code = await deps.run(system32(os.env, "taskkill.exe"), ["/PID", String(pid), "/T", "/F"]);
    if (code !== 0 && code !== 128) throw new Error(`taskkill /PID ${pid} exit ${code}`);
    return;
  }
  // false: no such process (group)
  const send = (target: number, sig: NodeJS.Signals | 0) => {
    try {
      deps.kill(target, sig);
      return true;
    } catch (e) {
      if (isEsrch(e)) return false;
      throw e;
    }
  };
  // shortcut: a pid that leads no process group (not from startProcess) is signalled alone and its children survive, walk the tree if a caller needs that
  const target = send(-pid, "SIGTERM") ? -pid : pid;
  if (target === pid && !send(pid, "SIGTERM")) return;
  for (let i = 0; i < 30; i++) {
    await deps.sleep(100);
    if (!send(target, 0)) return;
  }
  send(target, "SIGKILL");
}

export async function runToEnd(
  command: string,
  args: string[],
  opts: { os?: Os; env?: Record<string, string>; input?: string } = {},
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const c = startProcess(command, args, { os: opts.os, env: opts.env });
  let stdout = "";
  let stderr = "";
  c.stdout!.setEncoding("utf8").on("data", (d) => (stdout += d));
  c.stderr!.setEncoding("utf8").on("data", (d) => (stderr += d));
  return new Promise((resolve, reject) => {
    c.on("error", reject);
    c.on("close", (code) => resolve({ code, stdout, stderr }));
    c.stdin!.on("error", () => {}); // child may exit before reading input; close event still reports it
    if (opts.input !== undefined) c.stdin!.write(opts.input);
    c.stdin!.end();
  });
}
