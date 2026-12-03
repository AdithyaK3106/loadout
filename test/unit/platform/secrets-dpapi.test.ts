import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { realOs } from "../../../src/platform/paths";
import { dpapiBackend, PROTECT_PS, UNPROTECT_PS } from "../../../src/platform/secrets/dpapi";
import { type RunOpts, type RunResult, runTool, type SecretsDeps, secretsDeps } from "../../../src/platform/secrets/index";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const enc = (s: string) => Buffer.from(s, "utf16le").toString("base64");
const ARGS = (s: string) => ["-NoProfile", "-NonInteractive", "-EncodedCommand", enc(s)];
const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
const R = (code: number | null, stdout = "", stderr = ""): RunResult => ({ code, stdout, stderr });
const T = (s: string) => b64(`v1:${s}`); // stored values carry a v1: tag
const SECRET = `lo-test-secret-${Math.random().toString(36).slice(2)}\nzä l2="q"`;

type Call = { cmd: string; args: string[]; opts: RunOpts };
function setup(...queue: RunResult[]) {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "secrets-dpapi-")));
  dirs.push(d);
  const home = path.join(d, "home");
  const calls: Call[] = [];
  const o = { ...realOs(), env: { ...realOs().env, LOADOUT_HOME: home } as Record<string, string> };
  const deps: SecretsDeps = {
    ...secretsDeps,
    platform: "win32",
    os: o,
    timeoutMs: 777,
    dpapiTimeoutMs: 888,
    run: async (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      return queue.shift() ?? R(0);
    },
  };
  return { calls, deps, file: (k: string) => path.join(home, "secrets", `${k}.dpapi`) };
}

const hasPwsh = secretsDeps.hasTool("pwsh", realOs());
describe("powershell", () => {
  test("scripts are constant and value-free; encoded under 8000 chars", () => {
    for (const s of [PROTECT_PS, UNPROTECT_PS]) {
      for (const bad of ["$env:", "secrets", ".dpapi", "-Key"]) expect(s).not.toContain(bad);
      expect(enc(s).length).toBeLessThan(8000);
    }
  });
  test.if(hasPwsh)("round-trips a multi-line non-ASCII value through real pwsh", async () => {
    const run = (s: string, input: string) => runTool("pwsh", ARGS(s), { input, os: realOs(), timeoutMs: 20000 });
    const input = b64('zä\nl2="q"');
    const p = await run(PROTECT_PS, input);
    expect(p.code).toBe(0);
    expect(p.stdout.trim()).not.toBe("");
    const u = await run(UNPROTECT_PS, p.stdout.trim());
    expect(u.code).toBe(0);
    expect(u.stdout.trim()).toBe(input);
  }, 60000);
});

describe("dpapi", () => {
  test("set runs protect and writes ciphertext file", async () => {
    const t = setup(R(0, "01000000d08c9ddf\n"));
    await dpapiBackend(t.deps).set("API_KEY", "v");
    expect(t.calls[0].cmd).toBe("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"); // absolute: never found through PATH or the cwd
    expect(t.calls[0].args).toEqual(ARGS(PROTECT_PS));
    expect(t.calls[0].opts.input).toBe(T("v"));
    expect(t.calls[0].opts.timeoutMs).toBe(888);
    expect(fs.readFileSync(t.file("API_KEY"), "utf8")).toBe("01000000d08c9ddf");
  });
  test("default dpapi timeout is 20 s, independent of deps.timeoutMs", async () => {
    const t = setup(R(0, "cafe"));
    delete t.deps.dpapiTimeoutMs;
    await dpapiBackend(t.deps).set("API_KEY", "v");
    expect(t.calls[0].opts.timeoutMs).toBe(20000);
  });
  test("get unprotects file text", async () => {
    const t = setup(R(0, "cafe"), R(0, T("a\nb")));
    const b = dpapiBackend(t.deps);
    await b.set("API_KEY", "x");
    expect(await b.get("API_KEY")).toBe("a\nb");
    expect(t.calls[1].args).toEqual(ARGS(UNPROTECT_PS));
    expect(t.calls[1].opts.input).toBe("cafe");
  });
  test("WR-09: get refuses a value without the v1: tag", async () => {
    const t = setup(R(0, "cafe"), R(0, b64("v2:secret")), R(0, b64("")));
    const b = dpapiBackend(t.deps);
    await b.set("API_KEY", "x");
    for (let i = 0; i < 2; i++) {
      const e = await b.get("API_KEY").catch((x) => x);
      expect(e.code).toBe("LO-505");
      expect(e.message).not.toContain("secret");
    }
  });
  test("get with no file is undefined without spawning", async () => {
    const t = setup();
    expect(await dpapiBackend(t.deps).get("API_KEY")).toBeUndefined();
    expect(t.calls.length).toBe(0);
  });
  test("delete removes file; second delete resolves", async () => {
    const t = setup(R(0, "cafe"));
    const b = dpapiBackend(t.deps);
    await b.set("API_KEY", "x");
    await b.delete("API_KEY");
    expect(fs.existsSync(t.file("API_KEY"))).toBe(false);
    await b.delete("API_KEY");
  });
  test("failures are LO-505 and write nothing", async () => {
    const t = setup(R(1, "", "boom"), R(0, "  "));
    const b = dpapiBackend(t.deps);
    await expect(b.set("API_KEY", "v")).rejects.toMatchObject({ code: "LO-505" });
    await expect(b.set("API_KEY", "v")).rejects.toMatchObject({ code: "LO-505" });
    expect(fs.existsSync(t.file("API_KEY"))).toBe(false);
  });
  test("empty value is tagged so PowerShell never sees an empty string, and reads back empty (WR-05)", async () => {
    const t = setup(R(0, "cafe"), R(0, T("")));
    const b = dpapiBackend(t.deps);
    await b.set("API_KEY", "");
    expect(Buffer.from(t.calls[0].opts.input, "base64").toString()).not.toBe("");
    expect(await b.get("API_KEY")).toBe("");
  });
  test("CLIXML stderr is not put in the error message (WR-05)", async () => {
    const e = await dpapiBackend(setup(R(1, "", "#< CLIXML\n<Objs>...")).deps).set("K", "v").catch((x) => x);
    expect(e.code).toBe("LO-505");
    expect(e.message).not.toContain("CLIXML");
    expect(e.message).toContain("exit 1");
  });
  test("never in argv: value and base64 only on stdin", async () => {
    const t = setup(R(0, "cafe"), R(1, "", "bad"), R(0, T(SECRET)));
    const b = dpapiBackend(t.deps);
    await b.set("API_KEY", SECRET);
    await b.get("API_KEY").catch(() => {});
    await b.get("API_KEY");
    for (const c of t.calls) {
      for (const a of c.args) {
        expect(a).not.toContain(SECRET);
        expect(a).not.toContain(b64(SECRET));
      }
      for (const v of Object.values(c.opts.env ?? {})) expect(v).not.toContain(SECRET);
    }
    expect(t.calls[0].opts.input).toBe(T(SECRET));
  });
});
