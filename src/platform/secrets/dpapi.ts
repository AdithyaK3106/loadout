import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { LoadoutError } from "../errors";
import { writeFileAtomic } from "../fsx";
import { withLock } from "../locks";
import { resolvePaths } from "../paths";
import { system32 } from "../spawn";
import { type Backend, DPAPI_TIMEOUT_MS, type SecretsDeps } from "./index";

// PowerShell is only a crypto filter: constant scripts, value on stdin, no key/path/value in argv or script text (D-04).
// base64 both ways sidesteps Windows PowerShell 5.1 decoding stdin with the console codepage.
// shortcut: Constrained Language Mode may block [Console] and [Marshal] (assumption A4), Phase 7 CI records it.
export const PROTECT_PS = `$ErrorActionPreference='Stop'
$b64 = [Console]::In.ReadToEnd().Trim()
$ss = ConvertTo-SecureString -String ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($b64))) -AsPlainText -Force
ConvertFrom-SecureString -SecureString $ss`;

export const UNPROTECT_PS = `$ErrorActionPreference='Stop'
$ss = ConvertTo-SecureString -String ([Console]::In.ReadToEnd().Trim())
$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($ss)
try { [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr))) }
finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }`;

// ConvertTo-SecureString rejects "", so every stored value carries this prefix (stripped on read).
const TAG = "v1:";
const encoded = (script: string) => Buffer.from(script, "utf16le").toString("base64");
const ARGS = (script: string) => ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded(script)];

export function dpapiBackend(deps: SecretsDeps): Backend {
  const dir = join(resolvePaths(deps.os).home, "secrets");
  const file = (key: string) => join(dir, `${key}.dpapi`);
  const ps = async (script: string, input: string, key: string) => {
    const r = await deps.run(system32(deps.os.env, "WindowsPowerShell\\v1.0\\powershell.exe"), ARGS(script), { input, os: deps.os, timeoutMs: deps.dpapiTimeoutMs ?? DPAPI_TIMEOUT_MS });
    if (r.code !== 0) {
      let line = r.stderr.split("\n")[0].slice(0, 200);
      if (line.startsWith("#< CLIXML")) line = ""; // PowerShell error stream is CLIXML, not readable text
      throw new LoadoutError("LO-505", `powershell DPAPI step failed (exit ${r.code})${line ? `: ${line}` : ""}`, { backend: "dpapi", key, code: r.code });
    }
    return r.stdout.trim();
  };
  return {
    name: "dpapi",
    async set(key, value) {
      const cipher = await ps(PROTECT_PS, Buffer.from(TAG + value, "utf8").toString("base64"), key);
      if (cipher === "") throw new LoadoutError("LO-505", "powershell DPAPI step failed: empty output", { backend: "dpapi", key });
      await mkdir(dir, { recursive: true });
      await withLock(file(key), "secrets", () => writeFileAtomic(file(key), cipher));
    },
    async get(key) {
      let text: string;
      try {
        text = await readFile(file(key), "utf8");
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw e;
      }
      const plain = Buffer.from(await ps(UNPROTECT_PS, text.trim(), key), "base64").toString("utf8");
      // A file from another version or a corrupt one must not return a truncated secret.
      if (!plain.startsWith(TAG)) throw new LoadoutError("LO-505", "DPAPI value has no v1: tag (corrupt or from another version)", { backend: "dpapi", key });
      return plain.slice(TAG.length);
    },
    async delete(key) {
      await withLock(file(key), "secrets", () => rm(file(key), { force: true }));
    },
  };
}
