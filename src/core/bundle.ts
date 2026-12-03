import { chmod, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BEARER, SECRET } from "./events";
import type { Check } from "./install/doctor";
import { writeTar } from "./library/tar";

// ARCH §11 support-bundle: what a bug report needs, and nothing that must stay on this machine (FR-S4). Files are picked by
// name: config.json (hook token), secrets, session state (prompt text), backups and the library are never opened for packing.
// token counts (input_tokens, max_tokens...) are numbers, not credentials
const KEY = /(?<!(input|output|total|max|prompt|completion)_)tokens?|secret|passw|api[_-]?key|authorization|credential/i;
const URL_LOGIN = /(\w+:\/\/)[^\s/"'@]+@/g;
const DAY = /(\d{4}-\d{2}-\d{2})/;

export interface BundleOpts { home: string; userHome: string; out: string; now: number; version: string; doctor: () => Promise<Check[]> }

export async function supportBundle(o: BundleOpts): Promise<string[]> {
  const read = (f: string) => readFile(f, "utf8").catch(() => undefined);
  // Read only to blank the token wherever it appears.
  let hook: string | undefined;
  try { hook = (JSON.parse((await read(join(o.home, "config.json"))) ?? "{}") as { hook_token?: string }).hook_token; } catch {}
  const text = (s: string) => {
    let t = hook ? s.replaceAll(hook, "[redacted]") : s;
    t = t.replace(SECRET, "[redacted]").replace(BEARER, "[redacted]").replace(URL_LOGIN, "$1[redacted]@");
    return o.userHome ? t.replaceAll(o.userHome, "~").replaceAll(JSON.stringify(o.userHome).slice(1, -1), "~") : t;
  };
  // Under "env" every value goes (names stay): an MCP server's variables are where its credentials live.
  const walk = (v: unknown, hide = false): unknown => {
    if (Array.isArray(v)) return v.map((x) => walk(x, hide));
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, KEY.test(k) ? "[redacted]" : walk(x, hide || k === "env")]));
    if (hide) return "[redacted]";
    return typeof v === "string" ? text(v) : v;
  };
  const json = (s: string, space?: number) => { try { return JSON.stringify(walk(JSON.parse(s)), null, space); } catch { return text(s); } };

  const files: { path: string; data: Uint8Array }[] = [];
  const add = (path: string, body: string) => files.push({ path, data: Buffer.from(body) });
  const yaml = await read(join(o.home, "config.yaml"));
  if (yaml !== undefined) add("config.yaml", text(yaml));
  const manifest = await read(join(o.home, "state", "install-manifest.json"));
  if (manifest !== undefined) add("state/install-manifest.json", json(manifest, 2));
  // The last 3 days of events and logs.
  const since = new Date(o.now - 2 * 86_400_000).toISOString().slice(0, 10);
  for (const root of ["events", "logs"]) {
    for (const rel of (await readdir(join(o.home, root), { recursive: true }).catch(() => [] as string[])).sort()) {
      const name = rel.split("\\").join("/");
      if (!/\.(jsonl|log)$/.test(name) || (DAY.exec(name)?.[1] ?? "") < since) continue;
      const body = await read(join(o.home, root, rel));
      if (body !== undefined) add(`${root}/${name}`, name.endsWith(".jsonl") ? body.split("\n").map((l) => (l ? json(l) : l)).join("\n") : text(body));
    }
  }
  const checks = await o.doctor().catch((e): Check[] => [{ name: "doctor", status: "fail", detail: String(e) }]);
  add("doctor.json", JSON.stringify(walk(checks), null, 2));
  add("info.json", JSON.stringify({ loadout: o.version, platform: process.platform, arch: process.arch, bun: Bun.version, created: new Date(o.now).toISOString() }, null, 2));

  await writeFile(o.out, Bun.gzipSync(new Uint8Array(writeTar(files, "loadout-support"))), { mode: 0o600 });
  await chmod(o.out, 0o600).catch(() => {}); // `mode` is ignored when the file already exists
  return files.map((f) => f.path);
}
