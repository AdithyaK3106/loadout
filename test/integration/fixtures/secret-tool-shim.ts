// PATH shim for secret-tool (D-05 layer 2): logs argv, env and /proc/<pid>/cmdline of each real call, then forwards stdin.
// Linux only. Entry: bun --no-env-file secret-tool-shim.ts <logFile> <secret-tool args...>
import { spawn } from "node:child_process";
import { accessSync, appendFileSync, constants, readFileSync } from "node:fs";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";

// Live-keyring gate (D-08): the flag alone is spoofable, so also demand the wrapper's stock-bus record and a different, non-empty bus.
// keyring-session.ts always sets LOADOUT_STOCK_DBUS (possibly empty); a hand-set flag has no such record.
export function isPrivateKeyring(env: Record<string, string | undefined> = process.env): boolean {
  const bus = env.DBUS_SESSION_BUS_ADDRESS ?? "";
  return env.LOADOUT_PRIVATE_KEYRING === "1" && env.LOADOUT_STOCK_DBUS !== undefined && bus !== "" && bus !== env.LOADOUT_STOCK_DBUS;
}

export async function installShim(dir: string): Promise<{ binDir: string; log: string }> {
  const binDir = join(dir, "bin");
  await mkdir(binDir, { recursive: true });
  const q = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
  const log = join(binDir, "shim-log.jsonl");
  const launcher = join(binDir, "secret-tool");
  await writeFile(launcher, `#!/bin/sh\nexec ${q(process.execPath)} --no-env-file ${q(import.meta.path)} ${q(log)} "$@"\n`);
  await chmod(launcher, 0o755);
  return { binDir, log };
}

function findReal(skipDir: string): string | undefined {
  for (const d of (process.env.PATH ?? "").split(delimiter)) {
    if (!d || d === skipDir) continue;
    const p = join(d, "secret-tool");
    try {
      accessSync(p, constants.X_OK);
      return p;
    } catch {}
  }
}

if (import.meta.main) {
  const [logFile, ...toolArgs] = process.argv.slice(2) as [string, ...string[]];
  const real = findReal(dirname(logFile));
  if (!real) {
    console.error("secret-tool-shim: real secret-tool not found");
    process.exit(127);
  }
  const child = spawn(real, toolArgs, { stdio: ["pipe", "inherit", "inherit"] });
  const exited = new Promise<number>((r) => child.on("exit", (c) => r(c ?? 1))); // before the delay: a fast lookup exits inside it
  await new Promise((r) => setTimeout(r, 100)); // let the child exec; store then blocks on stdin
  let procCmdline: string | null = null;
  try {
    procCmdline = readFileSync(`/proc/${child.pid}/cmdline`, "utf8");
  } catch {}
  appendFileSync(logFile, JSON.stringify({ argv: toolArgs, env: process.env, procCmdline }) + "\n");
  child.stdin.on("error", () => {});
  process.stdin.pipe(child.stdin);
  process.exit(await exited);
}
