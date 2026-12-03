import { afterAll, afterEach, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { UpdateOpts } from "../../../src/core/update";
import { ai, clean, sandbox } from "../../helpers/ai";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const files = new Map<string, string>();
const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (r) => { const f = files.get(new URL(r.url).pathname); return f === undefined ? new Response("no", { status: 404 }) : new Response(f); } });
afterAll(() => server.stop(true));
afterEach(clean);

const body = "new-binary";
const manifest = JSON.stringify({ version: "v1.1.0", files: [{ target: "linux-x64", file: "loadout-linux-x64", bytes: body.length, sha256: createHash("sha256").update(body).digest("hex") }] });
files.set("/latest/download/manifest.json", manifest);
files.set("/latest/download/manifest.json.sig", sign(null, Buffer.from(manifest), privateKey).toString("base64"));
files.set("/latest/download/loadout-linux-x64", body);
for (const [k, v] of [...files]) files.set(k.replace("/latest/download", "/download/v1.1.0"), v);

function world() {
  const s = sandbox();
  const bin = path.join(s.d, "loadout");
  fs.writeFileSync(bin, "old-binary", { mode: 0o755 });
  const opts: UpdateOpts = { base: `http://127.0.0.1:${server.port}`, bin, home: s.home, current: "v1.0.0", target: "linux-x64", publicKey: publicKey.export({ type: "spki", format: "der" }).toString("base64"), platform: "linux", run: async (_b, a) => ({ code: 0, stdout: a[0] === "version" ? "loadout v1.1.0\n" : "" }) };
  return { ...s, bin, deps: { update: () => opts }, read: () => fs.readFileSync(bin, "utf8") };
}

test("a run from source cannot update", async () => {
  const s = sandbox();
  const r = await ai(["update"], s.os);
  expect([r.code, r.error.code]).toEqual([1, "source_run"]);
});

test("update plans, applies with the token, and undo rolls back", async () => {
  const w = world();
  const plan = await ai(["update"], w.os, w.deps);
  expect(plan.data).toMatchObject({ changed: false, current: "v1.0.0", latest: "v1.1.0" });
  expect(plan.data.changes.length).toBeGreaterThan(0);
  expect(w.read()).toBe("old-binary");
  expect((await ai(["update", "--yes"], w.os, w.deps)).error.code).toBe("needs_input");
  const done = await ai(["update", "--yes", "--plan-token", plan.data.plan_token], w.os, w.deps);
  expect(done.data).toMatchObject({ changed: true, current: "v1.1.0" });
  expect(w.read()).toBe(body);
  await ai(["undo"], w.os, w.deps);
  expect(w.read()).toBe("old-binary");
});
