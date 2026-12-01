import { basename } from "node:path";
import { RELEASE_PUBLIC_KEY } from "../core/release-key";
import { RELEASE_URL, rollback, selfUpdate, type UpdateOpts } from "../core/update";
import { realOs, resolvePaths } from "../platform/paths";
import { runToEnd } from "../platform/spawn";

const USAGE = "usage: loadout self-update [--check] [--version vX.Y.Z] | --rollback\n";

// The release build bakes the target in, so a musl or no-AVX2 install updates to the same variant.
function target(): string {
  const arch = process.platform === "win32" ? "windows" : process.platform;
  return process.env.LOADOUT_BUILD_TARGET ?? `${arch}-${process.arch}`;
}

export async function selfUpdateCmd(args: string[], current: string): Promise<number> {
  const o: { check?: boolean; version?: string; rollback?: boolean } = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--check") o.check = true;
    else if (args[i] === "--rollback") o.rollback = true;
    else if (args[i] === "--version" && args[i + 1]) o.version = args[++i];
    else return (process.stderr.write(USAGE), 2);
  }
  if (o.rollback && (o.check || o.version)) return (process.stderr.write(USAGE), 2);
  if (/^bun(\.exe)?$/i.test(basename(process.execPath))) return (process.stderr.write("self-update works on an installed binary, not on a run from source\n"), 2);
  const os = realOs();
  const opts: UpdateOpts = {
    base: os.env.LOADOUT_BASE_URL || RELEASE_URL, bin: process.execPath, home: resolvePaths(os).home, current, target: target(),
    publicKey: RELEASE_PUBLIC_KEY, platform: os.platform, check: o.check, version: o.version,
    run: (bin, a) => runToEnd(bin, a).then((r) => ({ code: r.code ?? 1, stdout: r.stdout }), (e) => ({ code: 1, stdout: String(e) })),
  };
  try {
    const r = await (o.rollback ? rollback(opts) : selfUpdate(opts));
    const say = { current: `loadout ${r.version} is up to date`, available: `${r.version} is available: run loadout self-update`, updated: `updated to ${r.version}. Restart Claude Code sessions. Undo with loadout self-update --rollback`, "rolled-back": `back on ${r.version}. Restart Claude Code sessions` };
    process.stdout.write(`${say[r.status]}\n`);
    return 0;
  } catch (e) {
    process.stderr.write(`${e instanceof Error ? e.message : e}\n`);
    return 1;
  }
}
