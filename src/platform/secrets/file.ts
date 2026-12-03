import { chmod, copyFile, lstat, mkdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { LoadoutError } from "../errors";
import { writeFileAtomic } from "../fsx";
import { withLock } from "../locks";
import { resolvePaths } from "../paths";
import { system32 } from "../spawn";
import { type Backend, KEY_RE, type SecretsDeps } from "./index";

const enoent = (e: unknown) => (e as NodeJS.ErrnoException).code === "ENOENT";

// Refuses a symlink (dangling or not) at a secrets path: writes and chmod would follow it. False when the path is absent.
async function present(p: string): Promise<boolean> {
  const l = await lstat(p).catch((e) => (enoent(e) ? undefined : Promise.reject(e)));
  if (l?.isSymbolicLink()) throw new LoadoutError("LO-505", "refusing to use a symlink for the secrets store", { backend: "file" });
  return l !== undefined;
}

// Always written first, so a valid file is never zero bytes (an empty file is a truncation, not "no secrets").
const HEADER = "# loadout secrets.env\n";

// Whole file counts as malformed on any bad line: never half-trust a corrupt secrets.env.
function parse(text: string): Map<string, string> | undefined {
  if (text === "") return undefined;
  const m = new Map<string, string>();
  for (const line of text.split("\n")) {
    if (line === "" || line.startsWith("#")) continue;
    const i = line.indexOf("=");
    if (i <= 0 || !KEY_RE.test(line.slice(0, i))) return undefined;
    try {
      const v = JSON.parse(line.slice(i + 1));
      if (typeof v !== "string") return undefined;
      m.set(line.slice(0, i), v);
    } catch {
      return undefined;
    }
  }
  return m;
}

async function tryParse(p: string): Promise<Map<string, string> | "missing" | undefined> {
  try {
    return parse(await readFile(p, "utf8"));
  } catch (e) {
    if (enoent(e)) return "missing";
    throw e;
  }
}

export function fileBackend(deps: SecretsDeps): Backend {
  const win = deps.platform === "win32";
  const home = resolvePaths(deps.os).home;
  const file = join(home, "secrets.env");
  const bak = `${file}.bak`;

  // shortcut: owner-only is best effort (an explicit owner ACE can persist), Phase 7 CI records the real icacls output
  function grantFor(): string {
    const env = deps.os.env;
    const get = (k: string) => Object.entries(env).find(([n]) => n.toUpperCase() === k)?.[1];
    const user = get("USERNAME");
    if (!user) throw new LoadoutError("LO-505", "cannot resolve the Windows user for the secrets.env ACL", { backend: "file" });
    const domain = get("USERDOMAIN");
    return domain ? `${domain}\\${user}` : user;
  }
  async function acl(p: string, perm: string): Promise<void> {
    const r = await deps.run(system32(deps.os.env, "icacls.exe"), [p, "/inheritance:r", "/grant:r", `${grantFor()}:${perm}`], { input: "", os: deps.os, timeoutMs: deps.timeoutMs });
    if (r.code !== 0) throw new LoadoutError("LO-505", "icacls failed on the secrets.env path", { backend: "file", code: r.code });
  }

  // POSIX: loosen -> 0600. win32: icacls owner-only. ENOENT ignored.
  async function tighten(p: string): Promise<void> {
    if (!(await present(p))) return;
    if (win) {
      await acl(p, "F");
      return;
    }
    const s = await stat(p);
    if (s.mode & 0o077) await chmod(p, 0o600);
  }

  async function read(): Promise<Map<string, string>> {
    await tighten(file);
    const main = await tryParse(file);
    if (main instanceof Map) return main;
    await tighten(bak); // only needed when the .bak is about to be read (one icacls per get on Windows, not two)
    const b = await tryParse(bak);
    if (b instanceof Map) return b;
    if (main === "missing" && b === "missing") return new Map();
    throw new LoadoutError("LO-502", "secrets.env and its .bak are unreadable", { path: file });
  }

  async function change(fn: (m: Map<string, string>) => boolean): Promise<void> {
    if (win) grantFor(); // fail before touching disk
    await present(home);
    await mkdir(home, { recursive: true, mode: 0o700 });
    // win32: an owner-only dir ACL that children inherit, so the tmp file never holds plaintext under a looser ACL.
    if (win) await acl(home, "(OI)(CI)F");
    else await chmod(home, 0o700);
    await withLock(file, "secrets", async () => {
      const m = await read();
      if (!fn(m)) return;
      // shortcut: .bak is hand-rolled for the non-JSON format (RESEARCH A5), fsx helpers are JSON-only
      if ((await tryParse(file)) instanceof Map) await copyFile(file, bak);
      const text = HEADER + [...m.keys()].sort().map((k) => `${k}=${JSON.stringify(m.get(k))}\n`).join("");
      await writeFileAtomic(file, text, undefined, 0o600);
      await tighten(file);
      await tighten(bak);
    });
  }

  return {
    name: "file",
    get: async (key) => (await read()).get(key),
    set: (key, value) => change((m) => (m.set(key, value), true)),
    delete: (key) => change((m) => m.delete(key)),
  };
}
