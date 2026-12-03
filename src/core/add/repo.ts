import { lstat, mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { TarEntry } from "../library/tar";

// `loadout ai add --from owner/repo`: what a repository holds, before anything of it is used.
export interface Found { name: string; path: string; description: string; tools: string; scripts: string[]; network: string[]; files: TarEntry[] }
export interface Scan { skills: Found[]; license: string }

export function parseRepoArg(arg: string): { repo: string; commit?: string } | undefined {
  const m = /^([A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9_.-]+)(?:@([0-9a-f]{40}))?$/.exec(arg);
  if (!m || m[1]!.split("/").some((x) => x === "." || x === "..")) return undefined;
  return { repo: m[1]!, ...(m[2] ? { commit: m[2] } : {}) };
}

const SCRIPT_EXT = /\.(sh|bash|zsh|py|js|mjs|cjs|ts|ps1|bat|cmd)$/i;
// Commands that fetch or install something. A bare URL counts only inside a script, where it is probably fetched.
const COMMAND = /\b(curl|wget|Invoke-WebRequest|iwr|git clone|npm (?:i|install)|pip3? install|npx|bunx|apt(?:-get)? install|brew install|requests\.|urllib|fetch\(|eval\(|exec\(|base64|bash -c|sh -c|nc -|allowed-tools|hooks:)/;
const URL_RE = /https?:\/\//;
const LICENSES: [RegExp, string][] = [[/Apache License/i, "Apache-2.0"], [/\bMIT License\b|Permission is hereby granted, free of charge/i, "MIT"], [/\bBSD\b.*License|Redistribution and use in source/i, "BSD"], [/GNU (Lesser |Affero )?General Public License/i, "GPL"], [/Mozilla Public License/i, "MPL-2.0"], [/ISC License/i, "ISC"], [/This is free and unencumbered software/i, "Unlicense"]];
const text = (d: Uint8Array) => (d.includes(0) ? undefined : new TextDecoder().decode(d));
// Whatever a repo says about itself is printed in a terminal: no control characters get through.
const plain = (s: string, n: number) => s.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]+/g, " ").replace(/\s+/g, " ").trim().slice(0, n);
const front = (t: string, key: string) => new RegExp(`^${key}:[ \\t]*(.+)$`, "m").exec(/^---\r?\n([\s\S]*?)\r?\n---/.exec(t)?.[1] ?? "")?.[1]?.trim().replace(/^["']|["']$/g, "");

export function scanRepo(entries: TarEntry[]): Scan {
  const lic = entries.find((e) => /^(LICENSE|LICENCE|COPYING|UNLICENSE)([-.][\w.-]+)?$/i.test(e.path));
  const licText = lic ? text(lic.data) ?? "" : "";
  const skills: Found[] = [];
  for (const e of entries.filter((x) => /(^|\/)SKILL\.md$/.test(x.path) && x.path.includes("/")).sort((a, b) => (a.path < b.path ? -1 : 1))) {
    const path = dirname(e.path);
    const files = entries.filter((x) => x.path.startsWith(`${path}/`));
    const md = text(e.data) ?? "";
    const scripts = files.filter((f) => f.mode & 0o100 || SCRIPT_EXT.test(f.path)).map((f) => f.path).sort();
    const network: string[] = [];
    for (const f of files) {
      const t = text(f.data);
      if (t === undefined) continue;
      const script = scripts.includes(f.path);
      t.split("\n").forEach((line, i) => {
        if (COMMAND.test(line) || (script && URL_RE.test(line))) network.push(`${f.path}:${i + 1}: ${line.trim().slice(0, 100)}`);
      });
    }
    skills.push({ name: plain(front(md, "name") || path.split("/").pop()!, 60), path, description: plain(front(md, "description") ?? "", 110), tools: plain(front(md, "allowed-tools") ?? "", 200), scripts: scripts.map((p) => plain(p, 120)), network: network.map((n) => plain(n, 160)), files });
  }
  return { skills, license: LICENSES.find(([re]) => re.test(licText))?.[1] ?? (lic ? "see LICENSE" : "unknown") };
}

// The hash `installContent` will check, computed the same way: the files as staged, with only the exec bit kept.
export async function contentHash(files: { rel: string; data: Uint8Array; mode: number }[]): Promise<string> {
  const { hashSource } = await import("../registry/lock");
  const dir = await mkdtemp(join(tmpdir(), "lo-hash-"));
  try {
    for (const f of files) {
      const to = join(dir, ...f.rel.split("/"));
      await mkdir(dirname(to), { recursive: true });
      await writeFile(to, f.data, { mode: f.mode & 0o100 ? 0o755 : 0o644 });
    }
    return (await hashSource(dir)) ?? "";
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// A local folder as the same entries a repository gives, under the folder's own name. Links are not followed.
export async function readFolder(dir: string, maxFiles = 2000, maxBytes = 20 * 1024 * 1024): Promise<TarEntry[]> {
  const root = resolve(dir);
  const out: TarEntry[] = [];
  let bytes = 0;
  const walk = async (at: string, rel: string): Promise<void> => {
    for (const name of (await readdir(at)).sort()) {
      if (name === ".git" || name === "node_modules") continue;
      const f = join(at, name);
      const st = await lstat(f);
      if (st.isDirectory()) await walk(f, `${rel}/${name}`);
      else if (st.isFile()) {
        bytes += st.size;
        if (out.length >= maxFiles || bytes > maxBytes) throw new Error(`${dir} is too large for an add-on (over ${maxFiles} files or ${maxBytes} bytes)`);
        out.push({ path: `${rel}/${name}`, data: await readFile(f), mode: st.mode & 0o777 });
      }
    }
  };
  await walk(root, basename(root));
  return out;
}
