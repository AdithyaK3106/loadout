import { mkdir, stat } from "node:fs/promises";
import { join, relative } from "node:path";
import { writeJsonAtomic } from "../src/platform/fsx";
import { regenerate } from "./gen-embedded";
import { runToEnd } from "../src/platform/spawn";

export const TARGETS = [
  "linux-x64", "linux-x64-baseline", "linux-x64-musl", "linux-arm64", "linux-arm64-musl",
  "darwin-x64", "darwin-arm64", "windows-x64", "windows-x64-baseline", "windows-arm64",
] as const;
export type Target = (typeof TARGETS)[number];

const ROOT = join(import.meta.dir, "..");
// shortcut: builds the spike probe, the only entry point until milestone B adds src/cli/main.ts; switch ENTRY then
export const ENTRY = join(ROOT, "test", "spikes", "probe", "probe.ts");
export const LOADOUT_ENTRY = join(ROOT, "src", "cli", "main.ts");
export const DIST = join(ROOT, "dist");

export function outName(name: string, target: Target): string {
  return `${name}-${target}${target.startsWith("windows-") ? ".exe" : ""}`;
}

export function compileArgs(entry: string, outfile: string, target?: Target, version?: string): string[] {
  return [
    "build", "--compile", "--minify",
    // Precompiled bytecode takes the binary's start from ~57 ms to ~21 ms (NFR-4: every hook and status line pays it).
    ...(entry === LOADOUT_ENTRY ? ["--bytecode", "--format=esm"] : []),
    ...(version ? ["--define", `process.env.LOADOUT_BUILD_VERSION=${JSON.stringify(version)}`] : []),
    ...(version && target ? ["--define", `process.env.LOADOUT_BUILD_TARGET=${JSON.stringify(target)}`] : []),
    ...(target ? [`--target=bun-${target}`] : []),
    `--outfile=${outfile}`, entry,
  ];
}

// shortcut: the first build of each non-host target downloads its runtime, so offline builds fail; CI caches Bun's folder in Phase 7
export async function compile(entry: string, outfile: string, target?: Target, version?: string, regen = true): Promise<void> {
  if (regen && entry === LOADOUT_ENTRY) await regenerate(); // the shipped binary never carries stale embedded assets
  const r = await runToEnd(process.execPath, compileArgs(entry, outfile, target, version));
  if (r.code !== 0) throw new Error(`bun build ${target ?? "host"} failed (exit ${r.code}): ${r.stderr}`);
}

// shortcut: musl and non-AVX2 hosts get the glibc/AVX2 build; pick by CPU features when the installer lands (ARCH §4.10)
export function hostTarget(platform: NodeJS.Platform = process.platform, arch: string = process.arch): Target {
  const t = `${platform === "win32" ? "windows" : platform}-${arch}`;
  if ((TARGETS as readonly string[]).includes(t)) return t as Target;
  throw new Error(`no build target for ${platform}-${arch}`);
}

export async function buildAll(entry: string = ENTRY, outdir: string = DIST) {
  await mkdir(outdir, { recursive: true });
  const sizes: Partial<Record<Target, number>> = {};
  const failed: { target: Target; error: string }[] = [];
  for (const t of TARGETS) {
    const out = join(outdir, outName("probe", t));
    try {
      await compile(entry, out, t);
      sizes[t] = (await stat(out)).size;
    } catch (e) {
      failed.push({ target: t, error: e instanceof Error ? e.message : String(e) });
    }
  }
  const result = {
    bun: Bun.version,
    entry: relative(ROOT, entry).split("\\").join("/"),
    minify: true as const,
    sizes,
    failed,
  };
  await writeJsonAtomic(join(outdir, "sizes.json"), result);
  return result;
}

if (import.meta.main) {
  const r = await buildAll();
  for (const [t, n] of Object.entries(r.sizes)) console.log(`${t}: ${(n / 1e6).toFixed(1)} MB`);
  for (const f of r.failed) console.error(`FAILED ${f.target}: ${f.error}`);
  process.exit(r.failed.length ? 1 : 0);
}
