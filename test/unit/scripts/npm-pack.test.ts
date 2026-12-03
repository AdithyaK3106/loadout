import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NPM_PLATFORMS, npmPack } from "../../../scripts/npm-pack";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const tmp = () => (dirs.push(fs.mkdtempSync(path.join(os.tmpdir(), "npm-"))), dirs.at(-1)!);

function release(dir: string) {
  const sums = NPM_PLATFORMS.map((p) => {
    fs.writeFileSync(path.join(dir, p.asset), `binary ${p.name}`);
    return `${createHash("sha256").update(`binary ${p.name}`).digest("hex")}  ${p.asset}`;
  });
  fs.writeFileSync(path.join(dir, "SHA256SUMS"), `${sums.join("\n")}\n`);
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ version: "v1.2.3" }));
}
const json = (f: string) => JSON.parse(fs.readFileSync(f, "utf8"));

test("writes the wrapper and one package per platform, all at the tag's version", async () => {
  const src = tmp(), out = path.join(tmp(), "npm");
  release(src);
  await npmPack({ version: "v1.2.3", release: src, out });
  const main = json(path.join(out, "getloadout", "package.json"));
  expect(main.version).toBe("1.2.3");
  expect(main.bin).toEqual({ loadout: "bin/loadout.js" });
  expect(main.optionalDependencies).toEqual({ "getloadout-linux-x64": "1.2.3", "getloadout-darwin-arm64": "1.2.3", "getloadout-win32-x64": "1.2.3" });
  expect(main.scripts).toBeUndefined();
  const linux = json(path.join(out, "getloadout-linux-x64", "package.json"));
  expect([linux.version, linux.os, linux.cpu, linux.libc]).toEqual(["1.2.3", ["linux"], ["x64"], ["glibc"]]);
  expect(fs.readFileSync(path.join(out, "getloadout-win32-x64", "bin", "loadout.exe"), "utf8")).toBe("binary getloadout-win32-x64");
  for (const d of fs.readdirSync(out)) for (const f of ["LICENSE", "THIRD_PARTY_NOTICES.md", "README.md"]) expect(fs.existsSync(path.join(out, d, f)), `${d}/${f}`).toBe(true);
  if (process.platform !== "win32") expect(fs.statSync(path.join(out, "getloadout-linux-x64", "bin", "loadout")).mode & 0o111).not.toBe(0);
});

test("a binary that does not match SHA256SUMS is refused", async () => {
  const src = tmp(), out = path.join(tmp(), "npm");
  release(src);
  fs.writeFileSync(path.join(src, NPM_PLATFORMS[0].asset), "tampered");
  await expect(npmPack({ version: "v1.2.3", release: src, out })).rejects.toThrow("checksum mismatch");
  await expect(npmPack({ version: "1.2.3", release: src, out })).rejects.toThrow("not a release tag");
});

test("a release folder of another version is refused", async () => {
  const src = tmp(), out = path.join(tmp(), "npm");
  release(src);
  await expect(npmPack({ version: "v1.2.4", release: src, out })).rejects.toThrow("holds v1.2.3");
});

test("x64 packages carry the build that runs without AVX2", () => {
  expect(NPM_PLATFORMS.filter((p) => p.cpu === "x64").map((p) => p.asset)).toEqual(["loadout-linux-x64-baseline", "loadout-windows-x64-baseline.exe"]);
});

const SHIM = path.resolve(import.meta.dir, "../../../scripts/npm/loadout.js");
const run = (shim: string, ...args: string[]) => Bun.spawnSync(["node", shim, ...args]);

test("the shim says what to do when the platform package is missing", () => {
  const d = tmp();
  fs.copyFileSync(SHIM, path.join(d, "loadout.js"));
  const r = run(path.join(d, "loadout.js"), "version");
  expect(r.exitCode).toBe(1);
  expect(r.stderr.toString()).toContain("install.sh");
});

// Windows cannot run a script renamed to .exe, so the pass-through is checked on POSIX only.
test.skipIf(process.platform === "win32")("the shim passes arguments and the exit code through", () => {
  const d = tmp();
  fs.mkdirSync(path.join(d, "bin"));
  fs.copyFileSync(SHIM, path.join(d, "bin", "loadout.js"));
  const dep = path.join(d, "node_modules", `getloadout-${process.platform}-${process.arch}`, "bin");
  fs.mkdirSync(dep, { recursive: true });
  fs.writeFileSync(path.join(dep, "loadout"), '#!/bin/sh\necho "got $*"\nexit 3\n', { mode: 0o755 });
  const r = run(path.join(d, "bin", "loadout.js"), "a", "b c");
  expect([r.exitCode, r.stdout.toString().trim()]).toEqual([3, "got a b c"]);
});

test("a binary installed by npm is not replaced by self-update, and one in the npx cache is not registered", async () => {
  const { npmGuard } = await import("../../../src/core/install/npm");
  expect(npmGuard("self-update", "/usr/lib/node_modules/getloadout-linux-x64/bin/loadout")).toContain("npm install -g getloadout@latest");
  expect(npmGuard("self-update", "C:\\Users\\a\\AppData\\Roaming\\npm\\node_modules\\getloadout-win32-x64\\bin\\loadout.exe")).toContain("npm install -g");
  expect(npmGuard("install", "/home/a/.npm/_npx/1f/node_modules/getloadout-linux-x64/bin/loadout")).toContain("npm install -g getloadout");
  expect(npmGuard("install", "/usr/lib/node_modules/getloadout-linux-x64/bin/loadout")).toBeUndefined();
  expect(npmGuard("install", "/tmp/bunx-1000-getloadout@latest/node_modules/getloadout-linux-x64/bin/loadout")).toContain("temporary");
  expect(npmGuard("install", "/home/a/.cache/pnpm/dlx/ab12/node_modules/getloadout-linux-x64/bin/loadout")).toContain("temporary");
  expect(npmGuard("self-update", "/home/a/.local/bin/loadout")).toBeUndefined();
});
