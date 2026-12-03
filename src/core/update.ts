import { createHash, createPublicKey, verify } from "node:crypto";
import { chmod, copyFile, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { writeJsonAtomic } from "../platform/fsx";
import { fetchBytes } from "./library/fetch";

// FR-I4 / ARCH §12.4. Trust comes from one thing: the ed25519 signature over manifest.json, checked against the key built
// into this binary. Everything downloaded after that is held to the manifest's SHA-256.
export const RELEASE_URL = "https://github.com/AdithyaK3106/loadout/releases";
const MAX_BINARY = 200 * 1024 * 1024;

export type Run = (bin: string, args: string[]) => Promise<{ code: number; stdout: string }>;
export interface UpdateOpts { base: string; bin: string; home: string; current: string; target: string; publicKey: string; platform: NodeJS.Platform; run: Run; version?: string; check?: boolean }
export interface UpdateResult { status: "current" | "available" | "updated" | "rolled-back"; version: string }
interface Manifest { version: string; files: { target: string; file: string; bytes: number; sha256: string }[] }

const parts = (v: string) => /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(v);
export function newer(a: string, b: string): boolean {
  const x = parts(a), y = parts(b);
  if (!x || !y) return false;
  for (let i = 1; i <= 3; i++) if (x[i] !== y[i]) return Number(x[i]) > Number(y[i]);
  if (!x[4] || !y[4]) return !x[4] && !!y[4];
  return x[4].localeCompare(y[4], "en", { numeric: true }) > 0;
}

const stateFile = (home: string) => join(home, "state", "update.json");

async function manifestOf(o: UpdateOpts, root: string): Promise<Manifest> {
  const raw = await fetchBytes(`${root}/manifest.json`);
  const sig = Buffer.from(new TextDecoder().decode(await fetchBytes(`${root}/manifest.json.sig`)).trim(), "base64");
  const key = createPublicKey({ key: Buffer.from(o.publicKey, "base64"), format: "der", type: "spki" });
  if (!verify(null, raw, key, sig)) throw new Error("the release manifest's signature does not match this build's key: nothing was changed");
  return JSON.parse(new TextDecoder().decode(raw)) as Manifest;
}

// Puts `from` where the binary is. A running .exe cannot be overwritten on Windows, but it can be renamed.
async function swap(o: UpdateOpts, from: Uint8Array): Promise<void> {
  const next = `${o.bin}.new`;
  await writeFile(next, from);
  await chmod(next, 0o755);
  if (o.platform === "win32") {
    await rm(`${o.bin}.old`, { force: true }).catch(() => {});
    await rename(o.bin, `${o.bin}.old`);
    await rename(next, o.bin).catch(async (e) => { await rename(`${o.bin}.old`, o.bin); throw e; });
  } else await rename(next, o.bin);
}

export async function selfUpdate(o: UpdateOpts): Promise<UpdateResult> {
  if (!o.publicKey) throw new Error("this build has no release key, so it cannot check an update: reinstall with the install script");
  if (o.version && !parts(o.version)) throw new Error(`not a version: ${o.version}`);
  const root = o.version ? `${o.base}/download/${o.version}` : `${o.base}/latest/download`;
  const m = await manifestOf(o, root);
  if (o.version && m.version !== o.version) throw new Error(`asked for ${o.version} but the signed manifest says ${m.version}`);
  // Without a named version an older (replayed) manifest is never installed.
  if (o.version ? m.version === o.current : !newer(m.version, o.current)) return { status: "current", version: o.current };
  if (o.check) return { status: "available", version: m.version };
  const f = m.files.find((x) => x.target === o.target);
  if (!f || !/^loadout-[a-z0-9-]+(\.exe)?$/.test(f.file)) throw new Error(`release ${m.version} has no build for ${o.target}`);
  const bytes = await fetchBytes(`${root}/${f.file}`, MAX_BINARY);
  if (createHash("sha256").update(bytes).digest("hex") !== f.sha256) throw new Error("download checksum mismatch: nothing was changed");

  const keep = join(o.home, "bin", `loadout-${o.current}${o.platform === "win32" ? ".exe" : ""}`);
  await mkdir(join(o.home, "bin"), { recursive: true });
  // The new binary is run from a copy first: one that cannot start is never put in place.
  const trial = join(o.home, "bin", `trial-${f.file}`);
  await writeFile(trial, bytes);
  await chmod(trial, 0o755);
  const v = await o.run(trial, ["version"]).finally(() => rm(trial, { force: true }));
  if (v.code !== 0 || !v.stdout.includes(m.version)) throw new Error(`the downloaded binary does not run as ${m.version}: nothing was changed`);

  await copyFile(o.bin, keep);
  await swap(o, bytes);
  // `install` brings hooks, agents and commands up to the new version.
  if ((await o.run(o.bin, ["install"])).code !== 0) {
    await swap(o, await readFile(keep));
    await o.run(o.bin, ["install"]);
    throw new Error(`loadout install failed on ${m.version}: rolled back to ${o.current}`);
  }
  await mkdir(join(o.home, "state"), { recursive: true });
  await writeJsonAtomic(stateFile(o.home), { previous: keep, previous_version: o.current });
  return { status: "updated", version: m.version };
}

export async function rollback(o: UpdateOpts): Promise<UpdateResult> {
  const s = await readFile(stateFile(o.home), "utf8").then((t) => JSON.parse(t) as { previous: string; previous_version: string }).catch(() => undefined);
  if (!s) throw new Error("no previous version to roll back to");
  await swap(o, await readFile(s.previous));
  await rm(stateFile(o.home), { force: true });
  if ((await o.run(o.bin, ["install"])).code !== 0) throw new Error(`rolled back to ${s.previous_version}, but loadout install failed: run it again`);
  return { status: "rolled-back", version: s.previous_version };
}
