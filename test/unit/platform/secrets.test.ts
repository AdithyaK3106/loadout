import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { LoadoutError } from "../../../src/platform/errors";
import { realOs } from "../../../src/platform/paths";
import { assertKey, backendInfo, pickBackend, runTool, selectBackend, type SecretsDeps, secretsDeps } from "../../../src/platform/secrets";

const fx = (n: string) => path.join(import.meta.dir, "fixtures", n);
const code = (p: Promise<unknown>) => p.then(() => "ok", (e) => (e instanceof LoadoutError ? e.code : String(e)));
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe("key", () => {
  test.each(["A", "GITHUB_TOKEN", "A" + "B".repeat(63)])("accepts %s", (k) => expect(() => assertKey(k)).not.toThrow());
  test.each(["", "a", "1A", "A-B", "A B", "A\nB", "A" + "B".repeat(64)])("rejects %j with LO-101", (k) => {
    expect(() => assertKey(k)).toThrow(expect.objectContaining({ code: "LO-101" }));
  });
  test("rejected key never appears in message or context", () => {
    try {
      assertKey("lo-test-secret-xyz");
      throw new Error("no throw");
    } catch (e) {
      const err = e as LoadoutError;
      expect(err.message).not.toContain("lo-test-secret-xyz");
      expect(JSON.stringify(err.context)).not.toContain("lo-test-secret-xyz");
    }
  });
});

describe("selection", () => {
  const mk = (platform: NodeJS.Platform, tool: boolean, dbus?: string): { d: SecretsDeps; calls: string[] } => {
    const calls: string[] = [];
    const env: Record<string, string | undefined> = dbus === undefined ? {} : { DBUS_SESSION_BUS_ADDRESS: dbus };
    return { calls, d: { ...secretsDeps, platform, os: { ...realOs(), env }, hasTool: (n) => (calls.push(n), tool) } };
  };
  test.each([
    ["darwin", true, "unix:path=/x", "keychain"],
    ["win32", false, undefined, "dpapi"],
    ["linux", true, "unix:path=/x", "libsecret"],
    ["linux", false, "unix:path=/x", "file"],
    ["linux", true, undefined, "file"],
    ["linux", true, "", "file"],
    ["freebsd", true, "unix:path=/x", "file"],
  ] as const)("%s tool=%s dbus=%s => %s", (p, tool, dbus, want) => {
    const { d, calls } = mk(p, tool, dbus);
    expect(pickBackend(d)).toBe(want);
    expect(backendInfo(d)).toEqual({ name: want, warn: want === "file" });
    if (p !== "linux") expect(calls).toEqual([]);
  });
});

describe("LO-505", () => {
  const base = { os: realOs(), timeoutMs: 5000 };
  test("echoes stdin", async () => {
    expect(await runTool(process.execPath, ["--no-env-file", fx("echo-stdin.ts")], { ...base, input: "a\nb=c" })).toMatchObject({ code: 0, stdout: "a\nb=c" });
  });
  test("timeout kills the tree and rejects", async () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "secrets-"));
    dirs.push(d);
    const pidFile = path.join(d, "pid");
    const t0 = Date.now();
    expect(await code(runTool(process.execPath, ["--no-env-file", fx("hang.ts"), pidFile], { ...base, input: "", timeoutMs: 300 }))).toBe("LO-505");
    expect(Date.now() - t0).toBeLessThan(3000);
    const pid = Number(fs.readFileSync(pidFile, "utf8"));
    // The kill is no longer awaited before the rejection (WR-09), so give it a moment.
    for (let i = 0; i < 50; i++) {
      try {
        process.kill(pid, 0);
      } catch {
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
  });
  test("WR-09: a hanging kill does not hang the timeout rejection", async () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "secrets-"));
    dirs.push(d);
    const pidFile = path.join(d, "pid");
    let pid = 0;
    const t0 = Date.now();
    const kill = (p: number) => ((pid = p), new Promise<void>(() => {}));
    expect(await code(runTool(process.execPath, ["--no-env-file", fx("hang.ts"), pidFile], { ...base, input: "", timeoutMs: 300, kill }))).toBe("LO-505");
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(pid).toBeGreaterThan(1);
    try {
      process.kill(pid, "SIGKILL"); // the fake kill left it running
    } catch {}
  });
  test("missing tool is LO-505", async () => {
    expect(await code(runTool("loadout-no-such-tool-xyz", [], { ...base, input: "" }))).toBe("LO-505");
  });
  test("non-zero exit is returned", async () => {
    expect((await runTool(process.execPath, ["--no-env-file", "-e", "process.exit(3)"], { ...base, input: "" })).code).toBe(3);
  });
});

describe("selectBackend", () => {
  type Call = { cmd: string; args: string[]; env?: Record<string, string> };
  const mk = (platform: NodeJS.Platform, tool: boolean, reply: (c: Call, input: string) => { code: number; stdout: string; stderr: string }) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "secrets-sel-"));
    dirs.push(home);
    const calls: Call[] = [];
    const d: SecretsDeps = {
      ...secretsDeps,
      platform,
      os: { ...realOs(), env: { LOADOUT_HOME: home, DBUS_SESSION_BUS_ADDRESS: "unix:path=/x" } },
      hasTool: () => tool,
      run: async (cmd, args, o) => {
        const c = { cmd, args, env: o.env };
        calls.push(c);
        return reply(c, o.input);
      },
    };
    return { d, calls, home };
  };
  const ok = { code: 0, stdout: "", stderr: "" };

  test.each([
    ["darwin", true, "keychain", false],
    ["win32", true, "dpapi", false],
    ["linux", true, "libsecret", false],
    ["linux", false, "file", true],
  ] as const)("selection %s tool=%s", (p, tool, name, warn) => {
    const b = selectBackend(mk(p, tool, () => ok).d);
    expect([b.name, b.warn]).toEqual([name, warn]);
  });

  test("key rejects LO-101 before any store call", async () => {
    const { d, calls } = mk("linux", true, () => ok);
    const b = selectBackend(d);
    expect(await code(b.set("bad key", "v"))).toBe("LO-101");
    expect(await code(b.get("a"))).toBe("LO-101");
    expect(await code(b.delete("1A"))).toBe("LO-101");
    expect(calls).toEqual([]);
  });

  const V = 'lo-test-secret-' + Math.random().toString(36).slice(2) + '\nl2="q"=x';
  const leaks = (calls: { args: string[]; env?: Record<string, string> }[]) => {
    const needles = [V, ...V.split("\n"), Buffer.from(V).toString("base64")];
    const hay = calls.flatMap((c) => [...c.args, ...Object.values(c.env ?? {})]);
    return hay.filter((h) => needles.some((n) => h.includes(n)));
  };
  const round = async (b: ReturnType<typeof selectBackend>) => {
    await b.set("KEY_A", V);
    expect(await b.get("KEY_A")).toBe(V);
    await b.delete("KEY_A");
  };

  test("never in argv: libsecret", async () => {
    let stored = "";
    const { d, calls } = mk("linux", true, (c, input) => {
      if (c.args[0] === "store") stored = input;
      return { code: 0, stdout: c.args[0] === "lookup" ? stored : "", stderr: "" };
    });
    await round(selectBackend(d));
    expect(calls.length).toBe(3);
    expect(leaks(calls)).toEqual([]);
  });
  test("never in argv: keychain", async () => {
    let stored = "";
    const { d, calls } = mk("darwin", true, (c, input) => {
      if (c.args[0] === "-i") stored = /-w (\S+)\n/.exec(input)![1]!;
      return { code: 0, stdout: c.args[0] === "find-generic-password" ? stored + "\n" : "", stderr: "" };
    });
    await round(selectBackend(d));
    expect(calls.length).toBe(3);
    expect(leaks(calls)).toEqual([]);
  });
  test("never in argv: dpapi", async () => {
    const { d, calls } = mk("win32", true, (c, input) => ({ code: 0, stdout: input.length > 0 && !input.includes("CIPHER") ? "CIPHER" : Buffer.from(`v1:${V}`).toString("base64"), stderr: "" }));
    await round(selectBackend(d));
    expect(calls.length).toBe(2);
    expect(leaks(calls)).toEqual([]);
  });
  test("never in argv: file spawns nothing", async () => {
    const { d, calls } = mk("linux", false, () => ok);
    await round(selectBackend(d));
    expect(calls).toEqual([]);
  });

  test("libsecret miss falls back to a value saved to the file (ssh/cron), rm clears both", async () => {
    const { d, home } = mk("linux", true, () => ({ code: 1, stdout: "", stderr: "" }));
    const f = selectBackend({ ...d, hasTool: () => false });
    await f.set("KEY_A", "from-ssh");
    const b = selectBackend(d);
    expect(await b.get("KEY_A")).toBe("from-ssh");
    await b.delete("KEY_A");
    expect(await f.get("KEY_A")).toBeUndefined();
    expect(fs.existsSync(path.join(home, "secrets.env"))).toBe(true);
  });

  test("LO-505 no fallback to file", async () => {
    const { d, home } = mk("linux", true, () => ({ code: 1, stdout: "", stderr: "Could not connect" }));
    expect(await code(selectBackend(d).set("KEY_A", "v"))).toBe("LO-505");
    expect(fs.existsSync(path.join(home, "secrets.env"))).toBe(false);
  });
});
