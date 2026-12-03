import { LoadoutError } from "../errors";
import { type Os, realOs } from "../paths";
import { buildSpawn, killTree, startProcess } from "../spawn";
import { dpapiBackend } from "./dpapi";
import { fileBackend } from "./file";
import { keychainBackend } from "./keychain";
import { libsecretBackend } from "./libsecret";

// Helpers here never log (D-03): errors carry the backend, key name, exit code and one trimmed line of tool text, never a value.
// Only selectBackend runs assertKey: calling a backend directly (tests, s13) skips the KEY check.

export type BackendName = "keychain" | "dpapi" | "libsecret" | "file";
export interface Backend {
  name: BackendName;
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}
export type RunResult = { code: number | null; stdout: string; stderr: string };
export interface RunOpts {
  input: string;
  env?: Record<string, string>;
  os: Os;
  timeoutMs: number;
  kill?: typeof killTree; // tests only
}
export interface SecretsDeps {
  platform: NodeJS.Platform;
  os: Os;
  run: (cmd: string, args: string[], opts: RunOpts) => Promise<RunResult>;
  hasTool: (name: string, os: Os) => boolean;
  service: string;
  timeoutMs: number;
  dpapiTimeoutMs?: number;
}

export const SECRETS_TIMEOUT_MS = 5000;
// PowerShell cold start on a CI runner can pass 5 s (07-07 S13 win32); libsecret and keychain keep 5 s (D-10).
export const DPAPI_TIMEOUT_MS = 20000;
export const KEY_RE = /^[A-Z][A-Z0-9_]{0,63}$/;

// The rejected string is never echoed: a caller may have put a value in the key slot.
export function assertKey(key: string): void {
  if (!KEY_RE.test(key)) throw new LoadoutError("LO-101", "invalid secret key name: must match ^[A-Z][A-Z0-9_]{0,63}$", {});
}

export async function runTool(cmd: string, args: string[], opts: RunOpts): Promise<RunResult> {
  let c;
  try {
    c = startProcess(cmd, args, { os: opts.os, env: opts.env });
  } catch (e) {
    throw new LoadoutError("LO-505", `cannot start ${cmd}: ${(e as NodeJS.ErrnoException).code ?? "error"}`, { cmd });
  }
  let stdout = "";
  let stderr = "";
  c.stdout!.setEncoding("utf8").on("data", (d) => (stdout += d));
  c.stderr!.setEncoding("utf8").on("data", (d) => (stderr += d));
  return new Promise((resolve, reject) => {
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      // Reject first: a kill that hangs (taskkill) must not hang the caller too.
      if (c.pid !== undefined) void (opts.kill ?? killTree)(c.pid, opts.os).catch(() => {});
      reject(new LoadoutError("LO-505", `${cmd} timed out after ${opts.timeoutMs} ms (keyring locked or waiting for a prompt?)`, { cmd }));
    }, opts.timeoutMs);
    c.on("error", () => {
      clearTimeout(timer);
      reject(new LoadoutError("LO-505", `${cmd} failed to run`, { cmd }));
    });
    c.on("close", (code) => {
      clearTimeout(timer);
      if (!timedOut) resolve({ code, stdout, stderr });
    });
    c.stdin!.on("error", () => {}); // child may exit before reading input
    c.stdin!.write(opts.input);
    c.stdin!.end();
  });
}

const hasTool = (name: string, os: Os) => {
  try {
    buildSpawn(name, [], os);
    return true;
  } catch {
    return false;
  }
};

export const secretsDeps: SecretsDeps = { platform: process.platform, os: realOs(), run: runTool, hasTool, service: "loadout", timeoutMs: SECRETS_TIMEOUT_MS };

// No env/config override and no cache (D-01): the PATH walk is cheap; selectBackend binds one backend once.
export function pickBackend(deps: SecretsDeps = secretsDeps): BackendName {
  if (deps.platform === "darwin") return "keychain";
  if (deps.platform === "win32") return "dpapi";
  if (deps.platform === "linux" && deps.hasTool("secret-tool", deps.os) && (deps.os.env.DBUS_SESSION_BUS_ADDRESS ?? "") !== "") return "libsecret";
  return "file";
}

export function backendInfo(deps: SecretsDeps = secretsDeps): { name: BackendName; warn: boolean } {
  const name = pickBackend(deps);
  return { name, warn: name === "file" };
}

// Binds one backend once (D-01..D-03): never catches backend errors, never falls back after selection. No list (milestone B).
export function selectBackend(deps: SecretsDeps = secretsDeps): Backend & { warn: boolean } {
  const name = pickBackend(deps);
  const impl = { keychain: keychainBackend, dpapi: dpapiBackend, libsecret: libsecretBackend, file: fileBackend }[name](deps);
  // A value saved over ssh or cron went to the file (no D-Bus there): a desktop session must still find it, and rm must remove it.
  const other = name === "libsecret" ? fileBackend(deps) : undefined;
  return {
    name,
    warn: name === "file",
    get: async (k) => (assertKey(k), (await impl.get(k)) ?? (await other?.get(k).catch(() => undefined))),
    set: async (k, v) => (assertKey(k), impl.set(k, v)),
    delete: async (k) => (assertKey(k), await impl.delete(k), await other?.delete(k).catch(() => {})),
  };
}
