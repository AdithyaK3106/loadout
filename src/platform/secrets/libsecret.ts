import { LoadoutError } from "../errors";
import type { Backend, RunResult, SecretsDeps } from "./index";

export function libsecretBackend(deps: SecretsDeps): Backend {
  // reducedEnv strips the bus address; it is an address, not a secret (D-10).
  const env = { DBUS_SESSION_BUS_ADDRESS: deps.os.env.DBUS_SESSION_BUS_ADDRESS ?? "" };
  const call = (args: string[], input: string) => deps.run("secret-tool", args, { input, env, os: deps.os, timeoutMs: deps.timeoutMs });
  const attrs = (key: string) => ["service", deps.service, "key", key];
  const fail = (op: string, key: string, r: RunResult, value?: string): never => {
    let line = r.stderr.split("\n")[0].slice(0, 200);
    if (value !== undefined && value !== "" && line.includes(value)) line = "";
    const hint = op === "store" ? " (keyring locked?)" : "";
    throw new LoadoutError("LO-505", `secret-tool ${op} failed (exit ${r.code}): ${line}${hint}`, { backend: "libsecret", key, code: r.code });
  };
  return {
    name: "libsecret",
    async set(key, value) {
      const r = await call(["store", "--label=loadout", ...attrs(key)], value);
      if (r.code !== 0) fail("store", key, r, value);
    },
    async get(key) {
      const r = await call(["lookup", ...attrs(key)], "");
      if (r.code === 0) return r.stdout;
      // A locked collection also looks like this (known limitation, RESEARCH).
      if (r.code === 1 && r.stdout === "" && r.stderr === "") return undefined;
      return fail("lookup", key, r);
    },
    async delete(key) {
      const r = await call(["clear", ...attrs(key)], "");
      if (r.code === 0) return;
      if (r.code === 1 && r.stderr === "") {
        // A locked collection also exits 1 silently: look the item up so a failed revoke is not reported as done.
        // Limitation: a lookup that also fails silently cannot be told from "gone".
        if ((await call(["lookup", ...attrs(key)], "")).code !== 0) return;
        fail("clear", key, { ...r, stderr: "item still present after clear (keyring locked?)" });
      }
      fail("clear", key, r);
    },
  };
}
