import { mkdir, readdir, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { hostname, userInfo } from "node:os";
import type { SessionResult } from "./session";
import type { Sandbox } from "./sandbox";
import { writeFileAtomic, writeJsonAtomic } from "../../../src/platform/fsx";

// Fixtures hold each value raw, JSON-escaped once (stream.jsonl), twice (hook stdin inside hooks.jsonl)
// and munged into a Claude Code project-folder name (every non-alphanumeric becomes "-").
const forms = (n: string) => {
  const once = JSON.stringify(n).slice(1, -1);
  return [n, once, JSON.stringify(once).slice(1, -1), n.replace(/[^A-Za-z0-9]/g, "-")];
};
// \1 is the quote with its escaping backslashes, so escaped keys match too. The MCP env record names the id CLAUDE_CODE_SESSION_ID.
const SESSION = /(\\*")(session_id|CLAUDE_CODE_SESSION_ID)\1\s*:\s*\1([^"\\]*)\1/g;

// Short values would clobber other text, so only ids of 8+ chars count.
export const sessionIds = (text: string): string[] => [...text.matchAll(SESSION)].map((m) => m[3]!).filter((v) => v.length >= 8);

// The runner's host name (full and short form); localhost would clobber URLs.
export const hostNames = (): string[] => {
  const h = [hostname(), hostname().split(".")[0], process.env.COMPUTERNAME].filter((n): n is string => !!n && n.toLowerCase() !== "localhost");
  return [...new Set(h)];
};

// WR-04/WR-05: whole-word pass for the OS user and host names. It runs last and skips <PLACEHOLDER>s, so a name like "ant" or "TOKEN" cannot break a token or home replacement.
const names = (out: string, list: string[], label: string): string => {
  const words = [...new Set(list)].filter((n) => n.length >= 3).sort((x, y) => y.length - x.length);
  if (!words.length) return out;
  const alt = words.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  return out.replace(new RegExp(`<[A-Z]+>|(?<![\\w])(?:${alt})(?![\\w])`, "g"), (m) => (m.startsWith("<") ? m : label));
};

// Replacements apply in the given order: callers pass the token first, then the sandbox root, then the temp folder, then the real home.
// ids: session ids learned elsewhere (sibling fixture files), scrubbed on top of the ones this text names.
export function scrub(text: string, replacements: [string, string][], ids: string[] = [], user = userInfo().username, hosts = hostNames()): string {
  let out = text;
  for (const [needle, label] of replacements) if (needle) for (const f of forms(needle)) out = out.split(f).join(label);
  // The session id also shows up in transcript paths, so every occurrence goes; a UUID cut short (a truncated excerpt) still starts with its first 8 hex digits.
  for (const id of new Set([...ids, ...sessionIds(text)]))
    out = /^[0-9a-f-]{36}$/i.test(id) ? out.replace(new RegExp(`${id.slice(0, 8)}[0-9a-f-]*`, "gi"), "<SESSION>") : out.split(id).join("<SESSION>");
  out = out.replace(/sk-ant-[A-Za-z0-9_-]+/g, "<TOKEN>").replace(SESSION, "$1$2$1:$1<SESSION>$1");
  // The OS user name leaks outside paths too (ls -l owner/group columns).
  return names(names(out, [user], "<USER>"), hosts, "<HOST>");
}

// Reads every file first so a session id named in one file (hooks.jsonl) is scrubbed from all of them (mcp-calls.jsonl).
export async function collectFixtures(srcDir: string, destDir: string, replacements: [string, string][]): Promise<{ names: string[]; ids: string[] }> {
  let entries;
  try {
    entries = await readdir(srcDir, { withFileTypes: true });
  } catch {
    return { names: [], ids: [] };
  }
  await rm(destDir, { recursive: true, force: true }); // stale files from an earlier run must not survive
  await mkdir(destDir, { recursive: true });
  const files: [string, string][] = [];
  for (const e of entries) if (e.isFile()) files.push([e.name, await readFile(join(srcDir, e.name), "utf8")]);
  const ids = [...new Set(files.flatMap(([, t]) => sessionIds(t)))];
  for (const [name, text] of files) await writeFileAtomic(join(destDir, name), scrub(text, replacements, ids));
  return { names: files.map(([n]) => n), ids };
}

export async function readJsonl(file: string): Promise<Record<string, unknown>[]> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch {
    return [];
  }
  const out: Record<string, unknown>[] = [];
  for (const l of text.split("\n")) {
    if (!l.trim()) continue;
    try {
      out.push(JSON.parse(l));
    } catch {} // a probe killed mid-write can leave a partial last line
  }
  return out;
}

// shortcut: a probe still flushing after the session closed appends to a fresh mcp-calls.jsonl, which lands in the next prefix; add a settle wait if fixtures show it
export async function saveSession(sb: Sandbox, prefix: string, s?: SessionResult): Promise<{ mcpCalls: Record<string, unknown>[]; hookCalls: Record<string, unknown>[] }> {
  if (s) {
    await writeFileAtomic(join(sb.fixtures, `${prefix}.stream.jsonl`), s.lines.join("\n"));
    await writeFileAtomic(join(sb.fixtures, `${prefix}.stderr.txt`), s.stderr);
    await writeJsonAtomic(join(sb.fixtures, `${prefix}.arrivals.json`), s.arrivals);
  }
  const mv = async (name: string) => {
    const to = join(sb.fixtures, `${prefix}.${name}`);
    try {
      await rename(join(sb.fixtures, name), to);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    return readJsonl(to);
  };
  return { mcpCalls: await mv("mcp-calls.jsonl"), hookCalls: await mv("hooks.jsonl") };
}
