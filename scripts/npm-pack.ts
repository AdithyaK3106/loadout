import { createHash } from "node:crypto";
import { chmod, copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { TAG } from "./release-build";

// Writes the npm packages from a release folder (dist/release, or `gh release download`). It never publishes: docs/RELEASING.md.
export const NPM_PLATFORMS = [
  { name: "getloadout-linux-x64", asset: "loadout-linux-x64-baseline", bin: "loadout", os: "linux", cpu: "x64", libc: "glibc" },
  { name: "getloadout-darwin-arm64", asset: "loadout-darwin-arm64", bin: "loadout", os: "darwin", cpu: "arm64" },
  { name: "getloadout-win32-x64", asset: "loadout-windows-x64-baseline.exe", bin: "loadout.exe", os: "win32", cpu: "x64" },
] as const;

const ROOT = join(import.meta.dir, "..");
const README = `# getloadout

Loadout picks the right Claude Code add-ons for each prompt. Docs: https://github.com/AdithyaK3106/loadout

    npm install -g getloadout
    loadout install

Install it globally: \`loadout install\` records the binary's path, so \`npx\` does not work for it.
Run \`loadout uninstall\` before \`npm uninstall -g getloadout\` or before removing that Node version. Removed it first? Install it again, then run \`loadout uninstall\`.
Update: close Claude Code, \`npm install -g getloadout@latest\`, then \`loadout install\`.

Systems: Linux x64 (glibc), macOS arm64, Windows x64. Others: install.sh or install.ps1.
`;

async function pkg(dir: string, manifest: object): Promise<void> {
  await mkdir(join(dir, "bin"), { recursive: true });
  for (const f of ["LICENSE", "THIRD_PARTY_NOTICES.md"]) await copyFile(join(ROOT, f), join(dir, f));
  await writeFile(join(dir, "README.md"), README);
  await writeFile(join(dir, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
}

export async function npmPack(o: { version: string; release: string; out: string }): Promise<void> {
  if (!TAG.test(o.version)) throw new Error(`not a release tag: ${o.version} (expected vMAJOR.MINOR.PATCH)`);
  const version = o.version.slice(1);
  // SHA256SUMS only proves the files match each other: an old download would pass under a new tag.
  const held = (JSON.parse(await readFile(join(o.release, "manifest.json"), "utf8")) as { version: string }).version;
  if (held !== o.version) throw new Error(`${o.release} holds ${held}, not ${o.version}`);
  const sums = new Map((await readFile(join(o.release, "SHA256SUMS"), "utf8")).trim().split("\n").map((l) => l.split(/\s+/).reverse() as [string, string]));
  const common = { version, license: "MIT", repository: { type: "git", url: "git+https://github.com/AdithyaK3106/loadout.git" } };
  await rm(o.out, { recursive: true, force: true });
  for (const p of NPM_PLATFORMS) {
    const bytes = await readFile(join(o.release, p.asset));
    if (createHash("sha256").update(bytes).digest("hex") !== sums.get(p.asset)) throw new Error(`checksum mismatch for ${p.asset}`);
    const dir = join(o.out, p.name);
    await pkg(dir, { name: p.name, ...common, description: `The loadout binary for ${p.os}-${p.cpu}`, os: [p.os], cpu: [p.cpu], ...("libc" in p ? { libc: [p.libc] } : {}), files: ["bin/", "THIRD_PARTY_NOTICES.md"] });
    await writeFile(join(dir, "bin", p.bin), bytes);
    await chmod(join(dir, "bin", p.bin), 0o755);
  }
  const main = join(o.out, "getloadout");
  await pkg(main, {
    name: "getloadout", ...common, description: "Picks the right Claude Code add-ons for each prompt", type: "commonjs",
    bin: { loadout: "bin/loadout.js" }, files: ["bin/", "THIRD_PARTY_NOTICES.md"], engines: { node: ">=18" },
    optionalDependencies: Object.fromEntries(NPM_PLATFORMS.map((p) => [p.name, version])),
  });
  await copyFile(join(ROOT, "scripts", "npm", "loadout.js"), join(main, "bin", "loadout.js"));
  await chmod(join(main, "bin", "loadout.js"), 0o755);
}

if (import.meta.main) {
  const out = join(ROOT, "dist", "npm");
  await npmPack({ version: process.argv[2] ?? "", release: process.argv[3] ?? join(ROOT, "dist", "release"), out });
  console.log(`packages written to ${out}; nothing was published`);
}
