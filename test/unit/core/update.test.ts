import { afterAll, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { waitFor } from "../../helpers/wait";
import { newer, rollback, selfUpdate, type UpdateOpts } from "../../../src/core/update";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const PUB = publicKey.export({ type: "spki", format: "der" }).toString("base64");
const sha = (b: string) => createHash("sha256").update(b).digest("hex");
const files = new Map<string, string>();
const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (r) => { const f = files.get(new URL(r.url).pathname); return f === undefined ? new Response("no", { status: 404 }) : new Response(f); } });
const dirs: string[] = [];
afterAll(() => { server.stop(true); for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

function publish(version: string, body: string, o: { prefix?: string; key?: typeof privateKey; sha?: string } = {}) {
  const p = o.prefix ?? "/latest/download";
  const manifest = JSON.stringify({ version, files: [{ target: "linux-x64", file: "loadout-linux-x64", bytes: Buffer.byteLength(body), sha256: o.sha ?? sha(body) }] });
  files.clear();
  files.set(`${p}/manifest.json`, manifest);
  files.set(`${p}/manifest.json.sig`, sign(null, Buffer.from(manifest), o.key ?? privateKey).toString("base64"));
  files.set(`${p}/loadout-linux-x64`, body);
}

function install(extra: Partial<UpdateOpts> = {}) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "up-"));
  dirs.push(d);
  const bin = path.join(d, "loadout");
  fs.writeFileSync(bin, "old-binary", { mode: 0o755 });
  const ran: string[] = [];
  const o: UpdateOpts = { base: `http://127.0.0.1:${server.port}`, bin, home: path.join(d, "home"), current: "v1.0.0", target: "linux-x64", publicKey: PUB, platform: "linux", run: async (b, args) => (ran.push(args[0]!), { code: 0, stdout: args[0] === "version" ? "loadout v1.1.0\n" : "" }), ...extra };
  return { o, bin, ran, read: () => fs.readFileSync(bin, "utf8") };
}

test("newer: semver order, pre-releases below their release", () => {
  expect(newer("v1.1.0", "v1.0.9")).toBe(true);
  expect(newer("v1.10.0", "v1.9.0")).toBe(true);
  expect(newer("v1.0.0", "v1.0.0")).toBe(false);
  expect(newer("v1.0.0", "v1.0.0-rc.1")).toBe(true);
  expect(newer("v1.0.0-rc.2", "v1.0.0-rc.1")).toBe(true);
  expect(newer("v1.0.0", "0.1.0-dev")).toBe(true);
});

test("update swaps the binary, keeps the old one, reruns install; rollback restores it", async () => {
  publish("v1.1.0", "new-binary");
  const t = install();
  expect(await selfUpdate({ ...t.o, check: true })).toMatchObject({ status: "available", version: "v1.1.0" });
  expect(t.read()).toBe("old-binary");
  expect(await selfUpdate(t.o)).toMatchObject({ status: "updated", version: "v1.1.0" });
  expect(t.read()).toBe("new-binary");
  expect(t.ran).toEqual(["version", "install"]);
  if (process.platform !== "win32") expect(fs.statSync(t.bin).mode & 0o111).not.toBe(0);
  expect(await rollback(t.o)).toMatchObject({ status: "rolled-back", version: "v1.0.0" });
  expect(t.read()).toBe("old-binary");
  await expect(rollback(t.o)).rejects.toThrow("no previous version");
});

test("nothing changes on a bad signature, a wrong checksum, no key, or an older release", async () => {
  const t = install();
  publish("v1.1.0", "new-binary", { key: generateKeyPairSync("ed25519").privateKey });
  await expect(selfUpdate(t.o)).rejects.toThrow("signature");
  publish("v1.1.0", "new-binary", { sha: sha("something else") });
  await expect(selfUpdate(t.o)).rejects.toThrow("checksum");
  publish("v1.1.0", "new-binary");
  await expect(selfUpdate({ ...t.o, publicKey: "" })).rejects.toThrow("no release key");
  publish("v0.9.0", "older");
  expect(await selfUpdate(t.o)).toMatchObject({ status: "current" });
  expect(t.read()).toBe("old-binary");
  expect(fs.readdirSync(path.dirname(t.bin)).filter((n) => n.endsWith(".new"))).toEqual([]);
});

test("a named version may be older; its manifest must say that version", async () => {
  const t = install({ run: async (_b, args) => ({ code: 0, stdout: args[0] === "version" ? "loadout v0.9.0\n" : "" }) });
  publish("v0.9.0", "older", { prefix: "/download/v0.9.0" });
  expect(await selfUpdate({ ...t.o, version: "v0.9.0" })).toMatchObject({ status: "updated" });
  publish("v1.2.0", "x", { prefix: "/download/v0.9.0" });
  await expect(selfUpdate({ ...t.o, version: "v0.9.0" })).rejects.toThrow("v1.2.0");
});

test("a new binary that does not run is never installed; a failing install puts the old one back", async () => {
  publish("v1.1.0", "new-binary");
  const a = install({ run: async () => ({ code: 1, stdout: "" }) });
  await expect(selfUpdate(a.o)).rejects.toThrow("does not run");
  await waitFor(() => a.read() === "old-binary", 5000, "rollback of a");
  expect(a.read()).toBe("old-binary");
  const b = install({ run: async (_b, args) => (args[0] === "version" ? { code: 0, stdout: "loadout v1.1.0\n" } : { code: 1, stdout: "" }) });
  await expect(selfUpdate(b.o)).rejects.toThrow("rolled back");
  await waitFor(() => b.read() === "old-binary", 5000, "rollback of b");
  expect(b.read()).toBe("old-binary");
});

test("A9: a prerelease with path characters is not a version", async () => {
  await expect(selfUpdate({ version: "1.0.0-/../../x" } as UpdateOpts)).rejects.toThrow(/release key|not a version/);
  expect(newer("1.0.0-/../x", "0.9.0")).toBe(false);
  expect(newer("1.0.0-beta.2", "1.0.0-beta.1")).toBe(true);
});
