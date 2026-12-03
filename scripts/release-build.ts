import { createHash, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { RELEASE_PUBLIC_KEY } from "../src/core/release-key";
import { compile, LOADOUT_ENTRY, outName, TARGETS, type Target } from "./build";
import { regenerate } from "./gen-embedded";
import { sbom } from "./sbom";

// Release artifacts: one binary per target named loadout-<target>[.exe] (what install.sh and install.ps1 download),
// SHA256SUMS in `sha256sum` format, manifest.json, its ed25519 signature (what self-update trusts) and a CycloneDX SBOM.
export const TAG = /^v\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/;

export interface Built { target: Target; file: string; bytes: number; sha256: string }

export async function releaseBuild(o: { version: string; outdir: string; targets?: readonly Target[]; build?: typeof compile; signingKey?: string; publicKey?: string }): Promise<Built[]> {
  if (!TAG.test(o.version)) throw new Error(`not a release tag: ${o.version} (expected vMAJOR.MINOR.PATCH)`);
  // Checked before the ten compiles: a key problem must not cost a whole build.
  const expected = o.publicKey ?? RELEASE_PUBLIC_KEY;
  // A release whose binaries cannot verify it would strand every user, so a key that does not match stops the build.
  if (expected && !o.signingKey) throw new Error("the binaries carry a release key but LOADOUT_SIGNING_KEY is not set");
  const key = o.signingKey ? createPrivateKey(o.signingKey) : undefined;
  if (key && createPublicKey(key).export({ type: "spki", format: "der" }).toString("base64") !== expected) throw new Error("LOADOUT_SIGNING_KEY does not match src/core/release-key.ts");
  const build = o.build ?? compile;
  if (!o.build) await regenerate(); // once, not per target
  await rm(o.outdir, { recursive: true, force: true });
  await mkdir(o.outdir, { recursive: true });
  const built: Built[] = [];
  for (const target of o.targets ?? TARGETS) {
    const file = outName("loadout", target);
    await build(LOADOUT_ENTRY, join(o.outdir, file), target, o.version, false);
    built.push({ target, file, bytes: (await stat(join(o.outdir, file))).size, sha256: createHash("sha256").update(await readFile(join(o.outdir, file))).digest("hex") });
  }
  await writeFile(join(o.outdir, "SHA256SUMS"), built.map((b) => `${b.sha256}  ${b.file}`).join("\n") + "\n");
  const manifest = `${JSON.stringify({ version: o.version, built_at: new Date().toISOString(), files: built.map(({ target, file, bytes, sha256 }) => ({ target, file, bytes, sha256 })) }, null, 2)}\n`;
  await writeFile(join(o.outdir, "manifest.json"), manifest);
  if (key) await writeFile(join(o.outdir, "manifest.json.sig"), `${sign(null, Buffer.from(manifest), key).toString("base64")}\n`);
  await writeFile(join(o.outdir, "sbom.cdx.json"), `${JSON.stringify(await sbom(o.version), null, 2)}\n`);
  return built;
}

if (import.meta.main) {
  const version = process.argv[2] ?? "";
  const built = await releaseBuild({ version, outdir: join(import.meta.dir, "..", "dist", "release"), signingKey: process.env.LOADOUT_SIGNING_KEY || undefined });
  for (const b of built) console.log(`${b.sha256}  ${b.file}  ${(b.bytes / 1e6).toFixed(1)} MB`);
}
