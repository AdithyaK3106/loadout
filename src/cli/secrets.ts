import { realOs, resolvePaths } from "../platform/paths";
import { selectBackend, backendInfo, KEY_RE } from "../platform/secrets";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { readJsonWithBak, writeJsonAtomic } from "../platform/fsx";
import { withLock } from "../platform/locks";

const defaultStdin = () => Bun.stdin.text();
const out = (s: string) => process.stdout.write(`${s}\n`);
const bad = (s: string) => (process.stderr.write(`${s}\n`), 2);

// Values never go on a command line: set reads one line from stdin (ARCH §4.6).
export async function secretsCmd(args: string[], backend: () => Pick<ReturnType<typeof selectBackend>, "name" | "get" | "set" | "delete"> = selectBackend, readStdin: () => Promise<string> = defaultStdin): Promise<number> {
  const { home } = resolvePaths(realOs());
  const [sub, key] = args;
  const names = join(home, "state", "secret-names.json");
  const readNames = async () => ((await readJsonWithBak<string[]>(names).catch(() => undefined))?.value ?? []).filter((n) => typeof n === "string");
  // The whole read-modify-write runs under one lock, so two `secrets set` calls cannot lose a name.
  const updateNames = async (fn: (cur: string[]) => string[]) => (await mkdir(join(home, "state"), { recursive: true }), withLock(names, "secret-names", async () => writeJsonAtomic(names, [...new Set(fn(await readNames()))].sort())));
  try {
    if (sub === "backend") {
      const b = backendInfo();
      out(`${b.name}${b.warn ? " (plain file: protected by file permissions only)" : ""}`);
      return 0;
    }
    if (sub === "list") {
      const list = await readNames();
      out(list.length ? list.join("\n") : "no secrets set through loadout");
      return 0;
    }
    if (!key || !KEY_RE.test(key)) return bad("usage: loadout secrets set <KEY> (value from stdin) | get <KEY> [--reveal] | rm <KEY> | list | backend   (KEY like FIRECRAWL_API_KEY)");
    const be = backend();
    if (sub === "set") {
      if (process.stdin.isTTY && readStdin === defaultStdin) return bad("pipe the value in so it is not echoed or kept in your shell history, for example: printf %s \"$TOKEN\" | loadout secrets set " + key);
      const value = (await readStdin()).split(/\r?\n/)[0]!.trim();
      if (!value) return bad("no value on stdin: pipe it in, for example: printf %s \"$TOKEN\" | loadout secrets set KEY");
      await be.set(key, value);
      await updateNames((l) => [...l, key]);
      out(`${key} saved (${be.name})`);
      return 0;
    }
    if (sub === "get") {
      const v = await be.get(key);
      out(args.includes("--reveal") ? (v ?? "(not set)") : v ? `${key} is set` : `${key} is not set`);
      return v ? 0 : 1;
    }
    if (sub === "rm") {
      await be.delete(key);
      await updateNames((l) => l.filter((n) => n !== key));
      out(`${key} removed`);
      return 0;
    }
    return bad("usage: loadout secrets set|get|rm|list|backend");
  } catch (e) {
    process.stderr.write(`loadout: ${(e as Error).message.split("\n")[0]}\n`);
    return 1;
  }
}
