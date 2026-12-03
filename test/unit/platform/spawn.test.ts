import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ChildProcess } from "node:child_process";
import { buildSpawn, escapeArgument, escapeCommand, killTree, reducedEnv, runToEnd, startProcess, type KillDeps } from "../../../src/platform/spawn";
import { realOs, type Os } from "../../../src/platform/paths";
import { tmpDir } from "../../helpers/tmp";

const printArgs = join(import.meta.dir, "fixtures", "print-args.ts");
const spawnTree = join(import.meta.dir, "fixtures", "spawn-tree.ts");

function collect(c: ChildProcess): Promise<string> {
  return new Promise((resolve, reject) => {
    let out = "";
    c.stdout!.on("data", (d) => (out += d));
    c.on("error", reject);
    c.on("close", () => resolve(out));
  });
}
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const B = "\\";
const bs = (n: number) => B.repeat(n);

function os(platform: NodeJS.Platform, env: Record<string, string>, cwd = platform === "win32" ? "C:\\w" : "/w"): Os {
  return { platform, env, homedir: "", cwd };
}
const only = (...paths: string[]) => (p: string) => paths.includes(p);

describe("escapeArgument golden values", () => {
  test.each([
    ["I am", false, `^"I^ am^"`],
    ["", false, `^"^"`],
    ["%PATH%", false, `^"^%PATH^%^"`],
    ['"foo"', false, `^"\\^"foo\\^"^"`],
    ["a&b", false, `^"a^&b^"`],
    [`${bs(2)}"`, false, `^"${bs(5)}^"^"`],
    [`bar${bs(2)}`, false, `^"bar${bs(4)}^"`],
    ["I am", true, `^^^"I^^^ am^^^"`],
  ] as const)("%j double=%j", (input, dbl, want) => {
    expect(escapeArgument(input, dbl)).toBe(want);
  });

  test("escapeCommand", () => {
    expect(escapeCommand("C:\\Program Files\\nodejs\\npx.cmd")).toBe("C:\\Program^ Files\\nodejs\\npx.cmd");
  });

  test("oracle: matches the original cross-spawn algorithm on 2000 seeded strings", () => {
    const alphabet = [B, '"', "a", " ", "%", "^", "&"];
    let seed = 12345;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff), seed >> 8);
    const meta = /([()\][%!^"`<>&|;, *?])/g;
    for (let i = 0; i < 2000; i++) {
      const len = rnd() % 11;
      let s = "";
      for (let j = 0; j < len; j++) s += alphabet[rnd() % alphabet.length];
      let ref = s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1");
      ref = `"${ref}"`.replace(meta, "^$1");
      expect(escapeArgument(s, false)).toBe(ref);
    }
  });

  test("no ReDoS on long backslash runs", () => {
    const t = performance.now();
    escapeArgument(`${bs(100000)}x`, false);
    expect(performance.now() - t).toBeLessThan(100);
  });
});

describe("buildSpawn linux", () => {
  test("PATH search, detached", () => {
    const s = buildSpawn("tool", ["x"], os("linux", { PATH: "/a:/b" }), {}, only("/b/tool"));
    expect(s.file).toBe("/b/tool");
    expect(s.args).toEqual(["x"]);
    expect(s.options.detached).toBe(true);
    expect(s.options.windowsVerbatimArguments).toBeUndefined();
  });
  test("relative path resolves against cwd", () => {
    const s = buildSpawn("./bin/tool", [], os("linux", { PATH: "/a" }), {}, only("/w/bin/tool"));
    expect(s.file).toBe("/w/bin/tool");
    expect(s.options.cwd).toBe("/w");
  });
  test("unresolved throws ENOENT", () => {
    expect(() => buildSpawn("nope", [], os("linux", { PATH: "/a" }), {}, () => false)).toThrow(expect.objectContaining({ code: "ENOENT" }));
  });
});

describe("buildSpawn win32", () => {
  test("mixed-case Path key, .EXE direct", () => {
    const s = buildSpawn("tool", ["a b"], os("win32", { Path: "C:\\a;C:\\b" }), {}, only("C:\\b\\tool.EXE"));
    expect(s.file).toBe("C:\\b\\tool.EXE");
    expect(s.args).toEqual(["a b"]);
    expect(s.options.windowsHide).toBe(true);
    expect(s.options.detached).not.toBe(true);
    expect(s.options.windowsVerbatimArguments).toBeUndefined();
  });
  test("PATHEXT order within a folder", () => {
    const s = buildSpawn("tool", [], os("win32", { Path: "C:\\a" }), {}, only("C:\\a\\tool.EXE", "C:\\a\\tool.CMD"));
    expect(s.file).toBe("C:\\a\\tool.EXE");
  });
  test("quoted PATH entries are unquoted", () => {
    const s = buildSpawn("tool", [], os("win32", { Path: '"C:\\Program Files\\a"' }), {}, only("C:\\Program Files\\a\\tool.EXE"));
    expect(s.file).toBe("C:\\Program Files\\a\\tool.EXE");
  });
  test("PATH order wins across folders", () => {
    const s = buildSpawn("tool", [], os("win32", { Path: "C:\\a;C:\\b" }), {}, only("C:\\a\\tool.CMD", "C:\\b\\tool.EXE"));
    expect(s.file).toBe("C:\\Windows\\System32\\cmd.exe");
    expect(s.args[3]).toContain("C:\\a\\tool.CMD");
  });
  test("npx.cmd shim through ComSpec", () => {
    const s = buildSpawn(
      "npx",
      ["-y", "pkg@1.0.0", "a b"],
      os("win32", { Path: "C:\\Program Files\\nodejs", ComSpec: "C:\\Windows\\system32\\cmd.exe" }),
      {},
      only("C:\\Program Files\\nodejs\\npx.CMD"),
    );
    expect(s.file).toBe("C:\\Windows\\system32\\cmd.exe");
    expect(s.args).toEqual([
      "/d",
      "/s",
      "/c",
      `"C:\\Program^ Files\\nodejs\\npx.CMD ^^^"-y^^^" ^^^"pkg@1.0.0^^^" ^^^"a^^^ b^^^""`,
    ]);
    expect(s.options.windowsVerbatimArguments).toBe(true);
  });
  test("node_modules .bin shim double-escapes", () => {
    const f = "C:\\p\\node_modules\\.bin\\tsc.CMD";
    const s = buildSpawn("tsc", ["a b"], os("win32", { Path: "C:\\p\\node_modules\\.bin" }), {}, only(f));
    expect(s.args[3]!.endsWith(`^^^"a^^^ b^^^""`)).toBe(true);
  });
  test(".bat outside node_modules double-escapes; newline rejected", () => {
    const o = os("win32", { Path: "C:\\t" });
    const s = buildSpawn("run", ['x"&echo INJECTED&"'], o, {}, only("C:\\t\\run.BAT"));
    expect(s.args[3]).toBe(`"C:\\t\\run.BAT ^^^"x\\^^^"^^^&echo^^^ INJECTED^^^&\\^^^"^^^""`);
    expect(() => buildSpawn("run", ["a\nb"], o, {}, only("C:\\t\\run.BAT"))).toThrow(/newline/);
  });
  test("explicit extension", () => {
    expect(buildSpawn("tool.exe", [], os("win32", { Path: "C:\\a" }), {}, only("C:\\a\\tool.exe")).file).toBe("C:\\a\\tool.exe");
  });
  test("cwd is not searched: unresolved throws ENOENT", () => {
    expect(() => buildSpawn("tool", [], os("win32", { Path: "C:\\a" }, "C:\\w"), {}, only("C:\\w\\tool.EXE"))).toThrow(
      expect.objectContaining({ code: "ENOENT" }),
    );
  });
  test("no ComSpec: cmd.exe from SystemRoot", () => {
    const s = buildSpawn("tool", [], os("win32", { Path: "C:\\a", SystemRoot: "D:\\Win" }), {}, only("C:\\a\\tool.CMD"));
    expect(s.file).toBe("D:\\Win\\System32\\cmd.exe");
  });
});

describe("reducedEnv", () => {
  test("linux allow-list plus declared", () => {
    const env = {
      PATH: "p", HOME: "h", LANG: "l", LC_CTYPE: "c", http_proxy: "x", HTTPS_PROXY: "y", TMPDIR: "t",
      PATHEXT: "e", AWS_SECRET_ACCESS_KEY: "s", GITHUB_TOKEN: "g",
    };
    expect(Object.keys(reducedEnv(env, "linux", { API_KEY: "k" })).sort()).toEqual(
      ["API_KEY", "HOME", "HTTPS_PROXY", "LANG", "LC_CTYPE", "PATH", "TMPDIR", "http_proxy"].sort(),
    );
  });
  test("win32 keeps shim vars with original case", () => {
    const env = {
      Path: "p", USERPROFILE: "u", SystemRoot: "r", TEMP: "t", TMP: "t", PATHEXT: "e", ComSpec: "c", windir: "w",
      APPDATA: "a", SECRET: "s",
    };
    expect(Object.keys(reducedEnv(env, "win32")).sort()).toEqual(
      ["ComSpec", "PATHEXT", "Path", "SystemRoot", "TEMP", "TMP", "USERPROFILE", "windir"].sort(),
    );
  });
  test("buildSpawn options.env equals reducedEnv", () => {
    const o = os("linux", { PATH: "/a", SECRET: "s" });
    expect(buildSpawn("x", [], o, { A: "b" }, only("/a/x")).options.env).toEqual(reducedEnv(o.env, "linux", { A: "b" }));
  });
});

function fakeDeps(over: Partial<KillDeps> = {}): KillDeps {
  return {
    kill: over.kill ?? (() => {}),
    run: over.run ?? (async () => 0),
    sleep: over.sleep ?? (async () => {}),
  };
}
const err = (code: string) => Object.assign(new Error(code), { code });

describe("killTree with fakes", () => {
  const linux = { platform: "linux" as const, env: {} };
  const win = { platform: "win32" as const, env: { SystemRoot: "D:\\Win" } };

  test("posix: group dies after one poll", async () => {
    const calls: [number, unknown][] = [];
    const sleeps: number[] = [];
    await killTree(1234, linux, fakeDeps({
      kill: (pid, sig) => {
        calls.push([pid, sig]);
        if (sig === 0) throw err("ESRCH");
      },
      sleep: async (ms) => void sleeps.push(ms),
    }));
    expect(calls).toEqual([[-1234, "SIGTERM"], [-1234, 0]]);
    expect(sleeps).toEqual([100]);
  });
  test("posix: stubborn group gets SIGKILL after 3000 ms", async () => {
    const calls: [number, unknown][] = [];
    const sleeps: number[] = [];
    await killTree(1234, linux, fakeDeps({
      kill: (pid, sig) => void calls.push([pid, sig]),
      sleep: async (ms) => void sleeps.push(ms),
    }));
    expect(sleeps.length).toBe(30);
    expect(sleeps.reduce((a, b) => a + b, 0)).toBe(3000);
    expect(calls.at(-1)).toEqual([-1234, "SIGKILL"]);
  });
  test("posix: SIGTERM ESRCH on group and pid resolves", async () => {
    let n = 0;
    await killTree(1234, linux, fakeDeps({ kill: () => { n++; throw err("ESRCH"); } }));
    expect(n).toBe(2);
  });
  test("posix: pid that leads no group is signalled alone", async () => {
    const calls: [number, unknown][] = [];
    await killTree(1234, linux, fakeDeps({
      kill: (pid, sig) => {
        calls.push([pid, sig]);
        if (pid < 0 || sig === 0) throw err("ESRCH");
      },
    }));
    expect(calls).toEqual([[-1234, "SIGTERM"], [1234, "SIGTERM"], [1234, 0]]);
  });
  test("invalid pid rejects without signalling", async () => {
    let n = 0;
    const deps = fakeDeps({ kill: () => void n++, run: async () => (n++, 0) });
    for (const pid of [0, 1, -5, 1.5, Number.NaN]) {
      await expect(killTree(pid, linux, deps)).rejects.toThrow(/invalid pid/);
      await expect(killTree(pid, win, deps)).rejects.toThrow(/invalid pid/);
    }
    expect(n).toBe(0);
  });
  test("posix: SIGKILL ESRCH resolves", async () => {
    await killTree(1234, linux, fakeDeps({
      kill: (_p, sig) => { if (sig === "SIGKILL") throw err("ESRCH"); },
    }));
  });
  test("posix: EPERM rejects", async () => {
    await expect(killTree(1234, linux, fakeDeps({ kill: () => { throw err("EPERM"); } }))).rejects.toThrow("EPERM");
  });
  test("win32: taskkill exit codes", async () => {
    const seen: [string, string[]][] = [];
    const mk = (code: number) => fakeDeps({ run: async (f, a) => (seen.push([f, a]), code) });
    await killTree(1234, win, mk(0));
    await killTree(1234, win, mk(128));
    expect(seen[0]).toEqual(["D:\\Win\\System32\\taskkill.exe", ["/PID", "1234", "/T", "/F"]]);
    await expect(killTree(1234, win, mk(1))).rejects.toThrow(/1234.*exit 1/);
  });
});

describe("startProcess real", () => {
  test("child gets reduced env only", async () => {
    const c = startProcess(process.execPath, ["-e", "process.stdout.write(JSON.stringify(process.env))"], {
      os: { ...realOs(), env: { ...process.env, LOADOUT_TEST_SECRET: "leak" } },
      env: { DECLARED_VAR: "yes" },
    });
    const env = JSON.parse(await collect(c)) as Record<string, string>;
    expect(env.LOADOUT_TEST_SECRET).toBeUndefined();
    expect(env.DECLARED_VAR).toBe("yes");
    expect(Object.keys(env).some((k) => k.toUpperCase() === "PATH")).toBe(true);
  }, 10000);

  test("argv round-trips byte for byte", async () => {
    const args = ["", "I am", '"foo"', "a&b", "%PATH%", `bar${bs(2)}`, `${bs(2)}"`, "$HOME", "*"];
    const c = startProcess(process.execPath, [printArgs, ...args]);
    expect(JSON.parse(await collect(c))).toEqual(args);
  }, 10000);

  test("killTree ends child and grandchild", async () => {
    const c = startProcess(process.execPath, [spawnTree]);
    try {
      const out = await new Promise<string>((resolve) => c.stdout!.once("data", (d) => resolve(String(d))));
      const gpid = Number(out.trim());
      expect(alive(gpid)).toBe(true);
      await killTree(c.pid!);
      const deadline = Date.now() + 3000;
      while ((alive(c.pid!) || alive(gpid)) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
      expect(alive(c.pid!)).toBe(false);
      expect(alive(gpid)).toBe(false);
    } finally {
      if (c.pid && alive(c.pid)) c.kill("SIGKILL");
    }
  }, 10000);

  test.if(process.platform === "win32")("win32 shim round-trips tricky args", async () => {
    const dir = join(tmpDir("lo-"), "my dir", "node_modules", ".bin");
    mkdirSync(dir, { recursive: true });
    const shim = join(dir, "print-args.cmd");
    writeFileSync(shim, `@"${process.execPath}" "${printArgs}" %*\r\n`);
    const args = ["I am", '"foo"', "a&b", "%PATH%", "()", "^<", ">&", "|;", `bar${bs(2)}`, `${bs(2)}"`];
    const c = startProcess(shim, args);
    expect(JSON.parse(await collect(c))).toEqual(args);
  }, 10000);

  test.if(process.platform === "win32")("win32 batch outside node_modules round-trips quote+metachar args", async () => {
    const dir = join(tmpDir("lo-"), "my dir");
    mkdirSync(dir, { recursive: true });
    const shim = join(dir, "print-args.cmd");
    writeFileSync(shim, `@"${process.execPath}" "${printArgs}" %*\r\n`);
    const args = ['{"u":"http://x?a=1&b=2"}', 'x"&echo INJECTED&"'];
    const c = startProcess(shim, args);
    expect(JSON.parse(await collect(c))).toEqual(args);
  }, 10000);
});

describe("runToEnd", () => {
  const exe = process.execPath;
  const echoStdin = 'let s="";process.stdin.setEncoding("utf8");process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>process.stdout.write(s))';
  test("collects stdout and code", async () => {
    expect(await runToEnd(exe, [printArgs, "a b"])).toEqual({ code: 0, stdout: '["a b"]', stderr: "" });
  });
  test("feeds utf8 stdin", async () => {
    const input = "héllo ✓ 日本\n";
    expect((await runToEnd(exe, ["-e", echoStdin], { input })).stdout).toBe(input);
  });
  test("collects stderr and nonzero code", async () => {
    const r = await runToEnd(exe, ["-e", 'console.error("boom");process.exit(3)']);
    expect(r.code).toBe(3);
    expect(r.stderr).toContain("boom");
  });
  test("ends stdin when no input is given", async () => {
    const r = await runToEnd(exe, ["-e", echoStdin]);
    expect(r.code).toBe(0);
  });
  test("rejects ENOENT", async () => {
    await expect(runToEnd("definitely-not-a-command-xyz", [])).rejects.toMatchObject({ code: "ENOENT" });
  });
});
