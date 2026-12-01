import { LoadoutError } from "../errors";
import type { Backend, RunResult, SecretsDeps } from "./index";

const SECURITY = "/usr/bin/security";
const PREFIX = "lo-b64:";
const MAX_LINE = 4000; // go-keyring rejects interactive commands over 4096 bytes

// shortcut: assumptions A2 (exit 44 / "could not be found"), A3 (`security -i` inner failures may not set the exit code, so output is scanned for "security:" lines) and A6 (no ACL prompt for items created by /usr/bin/security) are unverified until the Phase 7 macOS CI run.
export function keychainBackend(deps: SecretsDeps): Backend {
  const call = (args: string[], input: string) => deps.run(SECURITY, args, { input, os: deps.os, timeoutMs: deps.timeoutMs });
  const notFound = (r: RunResult) => r.code === 44 || (r.stdout + r.stderr).includes("could not be found");
  const fail = (op: string, key: string, r: RunResult): never => {
    const line = (r.stderr || r.stdout).split("\n")[0].slice(0, 200);
    throw new LoadoutError("LO-505", `security ${op} failed (exit ${r.code})${line ? `: ${line}` : ""}`, { backend: "keychain", key, code: r.code });
  };
  const hasSecurityLine = (s: string) => s.split("\n").some((l) => l.startsWith("security:"));
  return {
    name: "keychain",
    async set(key, value) {
      const line = `add-generic-password -U -s ${deps.service} -a ${key} -w ${PREFIX}${Buffer.from(value, "utf8").toString("base64")}\n`;
      if (Buffer.byteLength(line) > MAX_LINE) throw new LoadoutError("LO-505", "value too long for the macOS keychain command stream", { backend: "keychain", key });
      const r = await call(["-i"], line);
      if (r.code !== 0 || hasSecurityLine(r.stdout) || hasSecurityLine(r.stderr)) fail("add-generic-password", key, { ...r, stdout: "", stderr: "" }); // `security -i` may echo the command line (base64 of the value), so no tool text
    },
    async get(key) {
      const r = await call(["find-generic-password", "-s", deps.service, "-a", key, "-w"], "");
      if (r.code === 0) {
        const out = r.stdout.endsWith("\n") ? r.stdout.slice(0, -1) : r.stdout;
        return out.startsWith(PREFIX) ? Buffer.from(out.slice(PREFIX.length), "base64").toString("utf8") : out;
      }
      if (notFound(r)) return undefined;
      return fail("find-generic-password", key, r);
    },
    async delete(key) {
      const r = await call(["delete-generic-password", "-s", deps.service, "-a", key], "");
      if (r.code === 0 || notFound(r)) return;
      fail("delete-generic-password", key, r);
    },
  };
}
