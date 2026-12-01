import { describe, expect, test } from "bun:test";
import { realOs } from "../../../src/platform/paths";
import type { RunOpts, RunResult, SecretsDeps } from "../../../src/platform/secrets/index";
import { keychainBackend } from "../../../src/platform/secrets/keychain";
import { libsecretBackend } from "../../../src/platform/secrets/libsecret";

type Call = { cmd: string; args: string[]; opts: RunOpts };
function spy(...queue: (RunResult | Error)[]) {
  const calls: Call[] = [];
  const os = { ...realOs(), env: { DBUS_SESSION_BUS_ADDRESS: "unix:path=/x" } } as ReturnType<typeof realOs>;
  const deps: SecretsDeps = {
    platform: "linux",
    os,
    hasTool: () => true,
    service: "loadout",
    timeoutMs: 1234,
    run: async (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      const r = queue.shift() ?? { code: 0, stdout: "", stderr: "" };
      if (r instanceof Error) throw r;
      return r;
    },
  };
  return { calls, deps };
}
const R = (code: number | null, stdout = "", stderr = ""): RunResult => ({ code, stdout, stderr });
const lo505 = (p: Promise<unknown>) => expect(p).rejects.toMatchObject({ code: "LO-505" });
const SECRET = `lo-test-secret-${Math.random().toString(36).slice(2)}\nl2="q"`;

describe("libsecret", () => {
  test("set argv, stdin, env, timeout", async () => {
    const { calls, deps } = spy(R(0));
    await libsecretBackend(deps).set("API_KEY", "v");
    expect(calls[0].cmd).toBe("secret-tool");
    expect(calls[0].args).toEqual(["store", "--label=loadout", "service", "loadout", "key", "API_KEY"]);
    expect(calls[0].opts.input).toBe("v");
    expect(calls[0].opts.env).toEqual({ DBUS_SESSION_BUS_ADDRESS: "unix:path=/x" });
    expect(calls[0].opts.timeoutMs).toBe(1234);
  });
  test("service injection keeps label", async () => {
    const { calls, deps } = spy(R(0), R(0, "x"), R(0));
    const b = libsecretBackend({ ...deps, service: "loadout-spike-ab12" });
    await b.set("K", "v");
    await b.get("K");
    await b.delete("K");
    expect(calls[0].args).toEqual(["store", "--label=loadout", "service", "loadout-spike-ab12", "key", "K"]);
    expect(calls[1].args).toEqual(["lookup", "service", "loadout-spike-ab12", "key", "K"]);
    expect(calls[2].args).toEqual(["clear", "service", "loadout-spike-ab12", "key", "K"]);
  });
  test("get results", async () => {
    expect(await libsecretBackend(spy(R(0, "v\nw")).deps).get("K")).toBe("v\nw");
    expect(await libsecretBackend(spy(R(0)).deps).get("K")).toBe("");
    expect(await libsecretBackend(spy(R(1)).deps).get("K")).toBeUndefined();
    await lo505(libsecretBackend(spy(R(1, "", "Could not connect")).deps).get("K"));
    await lo505(libsecretBackend(spy(R(null)).deps).get("K"));
  });
  test("delete results", async () => {
    await libsecretBackend(spy(R(0)).deps).delete("K");
    const missing = spy(R(1), R(1));
    await libsecretBackend(missing.deps).delete("K");
    expect(missing.calls.map((c) => c.args[0])).toEqual(["clear", "lookup"]);
    const still = await libsecretBackend(spy(R(1), R(0, "still-here")).deps).delete("K").catch((x) => x);
    expect(still.code).toBe("LO-505");
    expect(JSON.stringify([still.message, still.context])).not.toContain("still-here");
    await lo505(libsecretBackend(spy(R(1, "", "The given address is empty")).deps).delete("K"));
  });
  test("set failures", async () => {
    const { deps } = spy(R(1, "", "x"));
    await lo505(libsecretBackend(deps).set("K", "v"));
    const t = Object.assign(new Error("t"), { code: "LO-505" });
    await expect(libsecretBackend(spy(t).deps).set("K", "v")).rejects.toMatchObject({ code: "LO-505" });
  });
  test("never in argv", async () => {
    const { calls, deps } = spy(R(0), R(0, "x"), R(0));
    const b = libsecretBackend(deps);
    await b.set("K", SECRET);
    await b.get("K");
    await b.delete("K");
    for (const c of calls) {
      expect(c.args.some((a) => a.includes(SECRET))).toBe(false);
      expect(Object.values(c.opts.env ?? {}).some((v) => v.includes(SECRET))).toBe(false);
    }
    expect(calls[0].opts.input).toBe(SECRET);
  });
  test("errors exclude value", async () => {
    const { deps } = spy(R(1, "", `bad ${SECRET}`));
    const e = (await libsecretBackend(deps).set("K", SECRET).catch((x) => x)) as { message: string; context: unknown };
    expect(e.message).not.toContain(SECRET);
    expect(JSON.stringify(e.context)).not.toContain(SECRET);
  });
});

describe("keychain", () => {
  test("set stream", async () => {
    const { calls, deps } = spy(R(0));
    await keychainBackend(deps).set("API_KEY", "a\nb");
    expect(calls[0].cmd).toBe("/usr/bin/security");
    expect(calls[0].args).toEqual(["-i"]);
    expect(calls[0].opts.input).toBe(`add-generic-password -U -s loadout -a API_KEY -w lo-b64:${Buffer.from("a\nb").toString("base64")}\n`);
    expect(calls[0].opts.env ?? {}).toEqual({});
  });
  test("set too long", async () => {
    const { calls, deps } = spy(R(0));
    await lo505(keychainBackend(deps).set("K", "x".repeat(4000)));
    expect(calls.length).toBe(0);
  });
  test("set results", async () => {
    await keychainBackend(spy(R(0)).deps).set("K", "v");
    await lo505(keychainBackend(spy(R(0, "security: SecKeychainItemCreateFromContent: error\n")).deps).set("K", "v"));
    await lo505(keychainBackend(spy(R(1)).deps).set("K", "v"));
  });
  test("set failure never echoes the command line or tool text (WR-01)", async () => {
    const b64 = Buffer.from(SECRET).toString("base64");
    const echo = `security: bad option\nadd-generic-password -w lo-b64:${b64}\n`;
    for (const r of [R(1, "", echo), R(1, echo), R(0, echo)]) {
      const e = await keychainBackend(spy(r).deps).set("K", SECRET).catch((x) => x);
      expect(e.code).toBe("LO-505");
      expect(e.message).toContain("exit");
      expect(JSON.stringify([e.message, e.context])).not.toMatch(new RegExp(`${b64}|lo-b64|security: bad`));
    }
  });
  test("get results", async () => {
    const { calls, deps } = spy(R(0, `lo-b64:${Buffer.from("a\nb").toString("base64")}\n`));
    expect(await keychainBackend(deps).get("API_KEY")).toBe("a\nb");
    expect(calls[0].args).toEqual(["find-generic-password", "-s", "loadout", "-a", "API_KEY", "-w"]);
    expect(await keychainBackend(spy(R(0, "plain\n")).deps).get("K")).toBe("plain");
    expect(await keychainBackend(spy(R(44, "", "x")).deps).get("K")).toBeUndefined();
    expect(await keychainBackend(spy(R(1, "", "The specified item could not be found in the keychain.")).deps).get("K")).toBeUndefined();
    await lo505(keychainBackend(spy(R(1, "", "other")).deps).get("K"));
  });
  test("delete results", async () => {
    const { calls, deps } = spy(R(0));
    await keychainBackend(deps).delete("API_KEY");
    expect(calls[0].args).toEqual(["delete-generic-password", "-s", "loadout", "-a", "API_KEY"]);
    await keychainBackend(spy(R(44)).deps).delete("K");
    await keychainBackend(spy(R(1, "", "could not be found")).deps).delete("K");
    await lo505(keychainBackend(spy(R(2, "", "boom")).deps).delete("K"));
  });
  test("never in argv", async () => {
    const { calls, deps } = spy(R(0), R(0, "x"), R(0));
    const b = keychainBackend(deps);
    await b.set("K", SECRET);
    await b.get("K");
    await b.delete("K");
    const b64 = Buffer.from(SECRET).toString("base64");
    for (const c of calls) {
      expect(c.args.some((a) => a.includes(SECRET) || a.includes(b64))).toBe(false);
      expect(Object.values(c.opts.env ?? {}).some((v) => v.includes(SECRET) || v.includes(b64))).toBe(false);
    }
    expect(calls[0].opts.input).not.toContain(SECRET);
    expect(calls[0].opts.input).toContain(b64);
  });
});
