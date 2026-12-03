import { afterAll, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { supportBundle } from "../../../src/core/bundle";
import { readTarGz } from "../../../src/core/library/tar";

const d = fs.mkdtempSync(path.join(os.tmpdir(), "sb-"));
afterAll(() => fs.rmSync(d, { recursive: true, force: true }));

test("support bundle: allowlisted files only, secrets and the user's folder name removed, old days left out", async () => {
  const home = path.join(d, "u", "loadout");
  const put = (rel: string, text: string) => (fs.mkdirSync(path.dirname(path.join(home, rel)), { recursive: true }), fs.writeFileSync(path.join(home, rel), text));
  const HOOK = "hooktok_0123456789abcdef";
  put("config.json", JSON.stringify({ hook_token: HOOK }));
  put("config.yaml", "api_key: abc123secret\nrouting:\n  default: raw\n");
  put("secrets.env", "GITHUB_TOKEN=zzz-do-not-ship\n");
  put("secrets/K.dpapi", "zzz-do-not-ship");
  put("state/install-manifest.json", JSON.stringify({ home, changes: [{ kind: "mcp", env: { DATABASE_URL: "postgres://u:pw-do-not-ship@h/db" }, note: `token ${HOOK}` }, { authorization: "zzz-do-not-ship" }] }));
  put("state/sessions/s1.json", JSON.stringify({ request: "zzz-do-not-ship" }));
  put("events/2026-11-30/s1.jsonl", `{"kind":"tool","data":{"name":"sk-abcdefgh12345678","cwd":${JSON.stringify(path.join(d, "u", "proj"))}}}\nnot json Bearer abcdef123456\n`);
  put("events/2026-11-01/old.jsonl", '{"kind":"old"}\n');
  put("logs/gateway-2026-11-29.log", "LO-900 password=hunter22\n");
  const out = path.join(d, "b.tar.gz");
  const names = await supportBundle({ home, userHome: path.join(d, "u"), out, now: Date.parse("2026-11-30T12:00:00Z"), version: "9.9.9", doctor: async () => [{ name: "hooks", status: "ok", detail: `in ${home}` }] });
  const files = new Map(readTarGz(fs.readFileSync(out)).map((e) => [e.path, Buffer.from(e.data).toString()]));
  expect([...files.keys()].sort()).toEqual(["config.yaml", "doctor.json", "events/2026-11-30/s1.jsonl", "info.json", "logs/gateway-2026-11-29.log", "state/install-manifest.json"]);
  expect(names.sort()).toEqual([...files.keys()].sort());
  const all = [...files.values()].join("\n");
  for (const bad of [HOOK, "abc123secret", "do-not-ship", "sk-abcdefgh12345678", "abcdef123456", "hunter22", path.join(d, "u"), JSON.stringify(path.join(d, "u")).slice(1, -1)]) expect(all, bad).not.toContain(bad);
  expect(files.get("config.yaml")).toContain("default: raw");
  expect(JSON.parse(files.get("info.json")!)).toMatchObject({ loadout: "9.9.9", platform: process.platform });
  if (process.platform !== "win32") expect(fs.statSync(out).mode & 0o777).toBe(0o600);
});

test("A13: token counts stay, credentials go, an empty userHome does not mangle text", async () => {
  const home = path.join(d, "v", "loadout");
  fs.mkdirSync(path.join(home, "state"), { recursive: true });
  fs.writeFileSync(path.join(home, "state", "install-manifest.json"), JSON.stringify({ input_tokens: 12, hook_token: "zzz-secret-val", access_token: "zzz-secret-val" }));
  const out = path.join(d, "c.tar.gz");
  await supportBundle({ home, userHome: "", out, now: Date.now(), version: "1", doctor: async () => [] });
  const m = Buffer.from(readTarGz(fs.readFileSync(out)).find((e) => e.path === "state/install-manifest.json")!.data).toString();
  expect(m).toContain('"input_tokens": 12');
  expect(m).not.toContain("zzz-secret-val");
  expect(m).not.toContain("~");
});
