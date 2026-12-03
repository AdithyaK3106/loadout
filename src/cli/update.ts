import { basename } from "node:path";
import { RELEASE_PUBLIC_KEY } from "../core/release-key";
import { npmGuard } from "../core/install/npm";
import { RELEASE_URL, rollback, selfUpdate, type UpdateOpts } from "../core/update";
import { realOs, resolvePaths } from "../platform/paths";
import { runToEnd } from "../platform/spawn";


// The release build bakes the target in, so a musl or no-AVX2 install updates to the same variant.
function target(): string {
  const arch = process.platform === "win32" ? "windows" : process.platform;
  return process.env.LOADOUT_BUILD_TARGET ?? `${arch}-${process.arch}`;
}

// The newest release's version (signature checked), for the daily notice. Throws when it cannot know.
export async function latestVersion(current: string): Promise<string> {
  if (/^bun(\.exe)?$/i.test(basename(process.execPath))) throw new Error("a run from source has no release to compare");
  const os = realOs();
  const r = await selfUpdate({
    base: os.env.LOADOUT_BASE_URL || RELEASE_URL, bin: process.execPath, home: resolvePaths(os).home, current, target: target(), publicKey: RELEASE_PUBLIC_KEY,
    platform: os.platform, check: true, run: () => Promise.reject(new Error("not used by a check")),
  });
  return r.version;
}

function releaseOpts(current: string): UpdateOpts {
  const os = realOs();
  return {
    base: os.env.LOADOUT_BASE_URL || RELEASE_URL, bin: process.execPath, home: resolvePaths(os).home, current, target: target(), publicKey: RELEASE_PUBLIC_KEY, platform: os.platform,
    run: (bin, a) => runToEnd(bin, a).then((r) => ({ code: r.code ?? 1, stdout: r.stdout }), (e) => ({ code: 1, stdout: String(e) })),
  };
}

// For `loadout ai`: the options of an installed binary, or nothing when this run cannot update itself.
export const installedUpdate = (current: string) => (/^bun(\.exe)?$/i.test(basename(process.execPath)) || npmGuard("self-update", process.execPath) ? undefined : () => releaseOpts(current));
