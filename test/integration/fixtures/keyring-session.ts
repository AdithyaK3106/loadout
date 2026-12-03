// Runs <cmd> inside a private dbus-run-session with a throwaway unlocked gnome-keyring (D-08 amended).
// Usage: bun test/integration/fixtures/keyring-session.ts <cmd> [args...]
// Exit: child's code; 3 = libsecret live run pending CI; 4 = not a private bus; 5 = user keyring files changed.
// Dev/CI helper, Linux only. Uses node:child_process directly: src/platform/spawn.ts reduces the env, the child needs the full one.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";

const THROWAWAY_PASSWORD = "loadout-throwaway"; // protects only the temp keyring, sent on stdin

const pending = (why: string): never => {
  console.error(`keyring-session: ${why}; libsecret live run pending CI`);
  process.exit(3);
};
const which = (name: string, path = process.env.PATH ?? ""): string | undefined =>
  path.split(delimiter).map((d) => join(d, name)).find((p) => existsSync(p));

const keyringDir = () => join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "keyrings");
function snapshot(): string {
  const dir = keyringDir();
  if (!existsSync(dir)) return "[]";
  return JSON.stringify(readdirSync(dir).sort().map((n) => { const s = statSync(join(dir, n)); return [n, s.size, s.mtimeMs]; }));
}

function inner(cmd: string[]): never {
  const bus = process.env.DBUS_SESSION_BUS_ADDRESS ?? "";
  if (!bus || bus === process.env.LOADOUT_STOCK_DBUS) {
    console.error("keyring-session: not a private bus");
    process.exit(4);
  }
  const d = spawnSync("gnome-keyring-daemon", ["--unlock", "--components=secrets"], { input: THROWAWAY_PASSWORD, encoding: "utf8" });
  if (d.status !== 0) {
    console.error(d.stderr || "keyring-session: gnome-keyring-daemon failed");
    process.exit(4);
  }
  const env = { ...process.env };
  for (const line of d.stdout.split("\n")) {
    const m = /^([A-Z_]+)=(.*)$/.exec(line.trim());
    if (m) env[m[1]!] = m[2]!;
  }
  const r = spawnSync(cmd[0]!, cmd.slice(1), { stdio: "inherit", env });
  process.exit(r.status ?? 1);
}

async function outer(cmd: string[]): Promise<never> {
  if (process.platform !== "linux") pending("Linux only");
  let tool = which("secret-tool");
  if (!tool) {
    // Per-user cache, never a fixed name in the shared tmp dir: the cached binary is executed first on PATH.
    const cache = join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "loadout-libsecret-tools");
    tool = join(cache, "usr", "bin", "secret-tool");
    if (existsSync(cache)) {
      const st = statSync(cache);
      if (st.uid !== process.getuid!() || st.mode & 0o022) pending("unsafe tool cache (not owned by you or group/other writable)");
    }
    if (!existsSync(tool)) {
      try {
        const work = mkdtempSync(join(tmpdir(), "loadout-apt-"));
        const dl = spawnSync("apt", ["download", "libsecret-tools"], { cwd: work, encoding: "utf8" });
        const deb = readdirSync(work).find((f) => f.endsWith(".deb"));
        if (dl.status !== 0 || !deb) throw new Error((dl.stderr || "apt download failed").trim().split("\n").pop());
        mkdirSync(cache, { recursive: true, mode: 0o700 });
        const x = spawnSync("dpkg", ["-x", join(work, deb), cache], { encoding: "utf8" });
        if (x.status !== 0 || !existsSync(tool)) throw new Error((x.stderr || "dpkg -x failed").trim());
        rmSync(work, { recursive: true, force: true });
      } catch (e) {
        pending(`cannot get secret-tool (${(e as Error).message})`);
      }
    }
  }
  if (!which("dbus-run-session")) pending("dbus-run-session not on PATH");
  if (!which("gnome-keyring-daemon")) pending("gnome-keyring-daemon not on PATH");

  const before = snapshot();
  const tmp = mkdtempSync(join(tmpdir(), "loadout-keyring-"));
  mkdirSync(join(tmp, "data"), { mode: 0o700 });
  mkdirSync(join(tmp, "run"), { mode: 0o700 });
  mkdirSync(join(tmp, "home"), { mode: 0o700 });
  const { GNOME_KEYRING_CONTROL: _drop, ...base } = process.env;
  const env = {
    ...base,
    PATH: `${dirname(tool!)}${delimiter}${process.env.PATH ?? ""}`,
    XDG_DATA_HOME: join(tmp, "data"),
    XDG_RUNTIME_DIR: join(tmp, "run"),
    HOME: join(tmp, "home"), // the child never sees the real home; only the tool cache and the guard above read it
    LOADOUT_PRIVATE_KEYRING: "1",
    LOADOUT_STOCK_PATH: process.env.PATH ?? "",
    LOADOUT_STOCK_DBUS: process.env.DBUS_SESSION_BUS_ADDRESS ?? "",
  };
  const cleanup = () => rmSync(tmp, { recursive: true, force: true });
  // dbus-run-session ends its private bus with the child; this only guarantees the temp dir goes too.
  for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => (cleanup(), process.exit(130)));
  let code = 1;
  try {
    code = await new Promise<number>((res) => {
      const c = spawn("dbus-run-session", ["--", process.execPath, "--no-env-file", import.meta.path, "--inner", ...cmd], { stdio: "inherit", env });
      c.on("exit", (n) => res(n ?? 1));
      c.on("error", () => res(1));
    });
  } finally {
    cleanup();
  }
  // The guard compares the user's folder, so it must look at the caller's XDG_DATA_HOME, which `snapshot` reads from this process.
  const guard = snapshot() !== before;
  if (guard) {
    console.error("keyring-session: GUARD: user keyring files changed");
    process.exit(5);
  }
  process.exit(code);
}

const args = process.argv.slice(2);
if (args[0] === "--inner") inner(args.slice(1));
else if (!args.length) {
  console.error("usage: bun test/integration/fixtures/keyring-session.ts <cmd> [args...]");
  process.exit(2);
} else await outer(args);
