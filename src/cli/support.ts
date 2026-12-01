import { resolve } from "node:path";
import { supportBundle } from "../core/bundle";
import { doctor } from "../core/install/doctor";
import { realOs, resolvePaths } from "../platform/paths";

export async function supportBundleCmd(args: string[], version: string): Promise<number> {
  if (args.length && !(args.length === 2 && args[0] === "--out")) return (process.stderr.write("usage: loadout support-bundle [--out <file>]\n"), 2);
  const os = realOs();
  const out = resolve(args[1] ?? `loadout-support-${new Date().toISOString().slice(0, 10)}.tar.gz`);
  try {
    const names = await supportBundle({ home: resolvePaths(os).home, userHome: os.homedir, out, now: Date.now(), version, doctor: () => doctor({ os }) });
    process.stdout.write(`wrote ${out} (${names.length} files)\nNothing was sent anywhere. Look through it before you attach it to an issue.\n`);
    return 0;
  } catch (e) {
    process.stderr.write(`${e instanceof Error ? e.message : e}\n`);
    return 1;
  }
}
