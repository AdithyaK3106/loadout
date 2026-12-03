import { generateKeyPairSync, verify } from "node:crypto";
import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { compileArgs, outName } from "../../../scripts/build";
import { releaseBuild, TAG } from "../../../scripts/release-build";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

test("only version tags are accepted", () => {
  for (const ok of ["v0.1.0", "v1.20.3", "v0.2.0-beta.1"]) expect(TAG.test(ok), ok).toBe(true);
  for (const bad of ["0.1.0", "v1", "v1.0", "main", "v1.0.0; rm -rf /", "v1.0.0\n"]) expect(TAG.test(bad), bad).toBe(false);
});

test("compile arguments bake in the version", () => {
  const a = compileArgs("e.ts", "out", "linux-x64", "v0.1.0");
  expect(a).toContain("--define");
  expect(a).toContain('process.env.LOADOUT_BUILD_VERSION="v0.1.0"');
  expect(compileArgs("e.ts", "out").includes("--define")).toBe(false);
});

test("release build names files like the install scripts expect and writes matching sums and a manifest", async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "rel-"));
  dirs.push(out);
  const built = await releaseBuild({
    version: "v0.1.0", outdir: out, targets: ["linux-x64", "windows-x64"], publicKey: "", // unsigned: the signed path has its own test
    build: async (_e, file, target) => void fs.writeFileSync(file, `binary for ${target}`),
  });
  expect(built.map((b) => b.file)).toEqual([outName("loadout", "linux-x64"), "loadout-windows-x64.exe"]);
  const sums = fs.readFileSync(path.join(out, "SHA256SUMS"), "utf8").trim().split("\n");
  expect(sums[0]).toBe(`${createHash("sha256").update("binary for linux-x64").digest("hex")}  loadout-linux-x64`);
  expect(JSON.parse(fs.readFileSync(path.join(out, "manifest.json"), "utf8")).files.map((f: any) => f.target)).toEqual(["linux-x64", "windows-x64"]);
  await expect(releaseBuild({ version: "latest", outdir: out })).rejects.toThrow("not a release tag");
});

test("the release workflow pins its actions, drops credentials and only runs on version tags", async () => {
  const yml = await Bun.file(path.resolve(import.meta.dir, "../../../.github/workflows/release.yml")).text();
  for (const m of yml.matchAll(/^\s*- uses: (\S+)/gm)) expect(m[1], m[1]).toMatch(/@[0-9a-f]{40}$/);
  expect(yml).toContain("persist-credentials: false");
  expect(yml).toMatch(/tags: \["v\*"\]/);
  // A GitHub pre-release is left out of releases/latest, which the install scripts and self-update fetch.
  expect(yml).not.toContain("--prerelease");
  expect(yml).toContain("(beta)");
  // The binaries embed modified MIT and Apache-2.0 text, so the license texts must travel with them.
  expect(yml).toMatch(/cp [^\n]*\bLICENSE\b[^\n]*\bTHIRD_PARTY_NOTICES\.md\b[^\n]*dist\/release/);
});

test("a compiled binary reports the baked version", async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "relv-"));
  dirs.push(out);
  const { compile, LOADOUT_ENTRY, hostTarget } = await import("../../../scripts/build");
  const bin = path.join(out, outName("loadout", hostTarget()));
  await compile(LOADOUT_ENTRY, bin, undefined, "v9.8.7");
  const r = Bun.spawnSync([bin, "version"]);
  expect(new TextDecoder().decode(r.stdout).trim()).toBe("loadout v9.8.7");
}, 60_000);

test("a signing key that is missing or wrong stops the release before any binary is compiled", async () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const other = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const outdir = fs.mkdtempSync(path.join(os.tmpdir(), "rel-early-"));
  dirs.push(outdir);
  let compiled = 0;
  const build = async () => void compiled++;
  await expect(releaseBuild({ version: "v1.0.0", outdir, build, signingKey: pem, publicKey: other })).rejects.toThrow("does not match");
  await expect(releaseBuild({ version: "v1.0.0", outdir, build, publicKey: publicKey.export({ type: "spki", format: "der" }).toString("base64") })).rejects.toThrow("LOADOUT_SIGNING_KEY");
  expect(compiled).toBe(0);
});

test("release signing: the signature verifies, a key that does not match stops the build, and the SBOM lists the dependencies", async () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pub = publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const outdir = fs.mkdtempSync(path.join(os.tmpdir(), "rel-sign-"));
  dirs.push(outdir);
  const build = async (_e: string, out: string) => void fs.writeFileSync(out, "bin");
  const o = { version: "v1.0.0", outdir, targets: ["linux-x64"] as const, build };
  await releaseBuild({ ...o, signingKey: pem, publicKey: pub });
  const sig = Buffer.from(fs.readFileSync(path.join(outdir, "manifest.json.sig"), "utf8").trim(), "base64");
  expect(verify(null, fs.readFileSync(path.join(outdir, "manifest.json")), publicKey, sig)).toBe(true);
  const bom = JSON.parse(fs.readFileSync(path.join(outdir, "sbom.cdx.json"), "utf8"));
  const names = bom.components.map((c: { name: string }) => c.name);
  expect(names).toContain("bun");
  expect(names).toContain("zod");
  expect(names).toContain("@modelcontextprotocol/sdk");
  const other = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).toString("base64");
  await expect(releaseBuild({ ...o, signingKey: pem, publicKey: other })).rejects.toThrow("does not match");
  await expect(releaseBuild({ ...o, publicKey: pub })).rejects.toThrow("LOADOUT_SIGNING_KEY");
});
