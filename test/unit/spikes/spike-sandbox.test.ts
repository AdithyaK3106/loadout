import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { collectFixtures, hostNames, readJsonl, saveSession, scrub } from "../../spikes/harness/fixtures";
import { claudeBin, cmdHook, createSandbox, gitProject, spikeBase, disposeSandbox, hookOut, hookSettings, installProbe, mcpHook, sandboxEnv, seedOnboarding, type Sandbox } from "../../spikes/harness/sandbox";
import { realOs } from "../../../src/platform/paths";
import { reducedEnv } from "../../../src/platform/spawn";

const dirs: string[] = [];
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "sbt-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
const sb: Sandbox = { root: "/r", home: "/r/home", cfg: "/r/cfg", project: "/r/project", fixtures: "/r/fixtures" };

describe("sandboxEnv", () => {
  test("exact keys with token", () => {
    expect(sandboxEnv(sb, "linux", "tok")).toEqual({ HOME: sb.home, CLAUDE_CONFIG_DIR: sb.cfg, DISABLE_AUTOUPDATER: "1", TMPDIR: path.join(sb.home, "tmp"), CLAUDE_CODE_OAUTH_TOKEN: "tok" });
  });
  test("no token key without token", () => {
    expect("CLAUDE_CODE_OAUTH_TOKEN" in sandboxEnv(sb, "linux")).toBe(false);
    expect("CLAUDE_CODE_OAUTH_TOKEN" in sandboxEnv(sb, "linux", "")).toBe(false);
  });
  test("win32 adds USERPROFILE and points TMP/TEMP into the sandbox", () => {
    expect(sandboxEnv(sb, "win32").USERPROFILE).toBe(sb.home);
    expect(sandboxEnv(sb, "win32").TMP).toBe(path.join(sb.home, "tmp"));
    expect(sandboxEnv(sb, "win32").TEMP).toBe(path.join(sb.home, "tmp"));
  });
  test("win32 forces the Bash tool and passes Git Bash path; linux gets neither", () => {
    const old = process.env.CLAUDE_CODE_GIT_BASH_PATH;
    process.env.CLAUDE_CODE_GIT_BASH_PATH = "C:\\Git\\bash.exe";
    try {
      const w = sandboxEnv(sb, "win32");
      expect(w.CLAUDE_CODE_USE_POWERSHELL_TOOL).toBe("0");
      expect(w.CLAUDE_CODE_GIT_BASH_PATH).toBe("C:\\Git\\bash.exe");
      const l = sandboxEnv(sb, "linux");
      expect("CLAUDE_CODE_USE_POWERSHELL_TOOL" in l || "CLAUDE_CODE_GIT_BASH_PATH" in l).toBe(false);
      delete process.env.CLAUDE_CODE_GIT_BASH_PATH;
      expect("CLAUDE_CODE_GIT_BASH_PATH" in sandboxEnv(sb, "win32")).toBe(false);
    } finally {
      if (old === undefined) delete process.env.CLAUDE_CODE_GIT_BASH_PATH;
      else process.env.CLAUDE_CODE_GIT_BASH_PATH = old;
    }
  });
  test("reducedEnv isolates parent vars", () => {
    const e = reducedEnv({ PATH: "/bin", HOME: "/real", CLAUDE_CONFIG_DIR: "/real/.claude", CLAUDECODE: "1", CLAUDE_CODE_OAUTH_TOKEN: "parent" }, "linux", sandboxEnv(sb, "linux"));
    expect(e.HOME).toBe(sb.home);
    expect(e.CLAUDE_CONFIG_DIR).toBe(sb.cfg);
    expect(e.PATH).toBe("/bin");
    expect("CLAUDECODE" in e).toBe(false);
    expect("CLAUDE_CODE_OAUTH_TOKEN" in e).toBe(false);
  });
});

test("hookSettings shape", () => {
  const h = hookSettings("/x/probe", "/f", ["SessionStart", "UserPromptSubmit"]);
  const want = (ev: string) => ({ type: "command", command: "/x/probe", args: ["hook", ev, "--dir", "/f"], timeout: 10 });
  expect((h.hooks.SessionStart as any)[0].hooks[0]).toEqual(want("SessionStart"));
  expect((h.hooks.UserPromptSubmit as any)[0].hooks[0]).toEqual(want("UserPromptSubmit"));
});

test("createSandbox and disposeSandbox", async () => {
  const s = await createSandbox();
  expect(s.root.startsWith(spikeBase())).toBe(true);
  for (const d of [s.home, s.cfg, s.project, s.fixtures]) {
    expect(path.dirname(d)).toBe(s.root);
    expect(fs.readdirSync(d)).toEqual(d === s.home ? ["tmp"] : []);
  }
  await disposeSandbox(s);
  expect(fs.existsSync(s.root)).toBe(false);
});

test("spikeBase: override, own root on win32, tmpdir elsewhere", () => {
  const o = (platform: NodeJS.Platform, env: Record<string, string> = {}) => ({ platform, env, homedir: "/h", cwd: "/" });
  expect(spikeBase(o("linux", { LOADOUT_SPIKE_TMP: "/clean" }))).toBe("/clean");
  expect(spikeBase(o("win32", { SystemDrive: "D:" }))).toBe("D:\\loadout-spike-tmp");
  expect(spikeBase(o("win32"))).toBe("C:\\loadout-spike-tmp");
  expect(spikeBase(o("linux"))).toBe(os.tmpdir());
});

test("createSandbox refuses a parent that Claude Code would load memory from", async () => {
  const base = tmp();
  fs.mkdirSync(path.join(base, "deep"));
  fs.writeFileSync(path.join(base, "CLAUDE.md"), "steer");
  await expect(createSandbox(path.join(base, "deep"))).rejects.toThrow(path.join(base, "CLAUDE.md"));
  fs.rmSync(path.join(base, "CLAUDE.md"));
  fs.mkdirSync(path.join(base, ".claude", "rules"), { recursive: true });
  await expect(createSandbox(base)).rejects.toThrow("rules");
  expect(fs.readdirSync(path.join(base, "deep"))).toEqual([]);
});

describe("scrub", () => {
  test("replacements in order, ignores empty", () => {
    expect(scrub("a /root/x /home/u", [["", "<E>"], ["/root", "<ROOT>"], ["/home/u", "<HOME>"]])).toBe("a <ROOT>/x <HOME>");
  });
  test("OS user name outside paths (ls -l columns), whole word only", () => {
    expect(scrub("-rw-r-- 1 jdoe jdoe 28 handoff jdoe2", [], [], "jdoe")).toBe("-rw-r-- 1 <USER> <USER> 28 handoff jdoe2");
    expect(scrub("a b", [], [], "ab")).toBe("a b");
  });
  test("WR-04: the user-name pass runs last and leaves tokens, homes and placeholders alone", () => {
    expect(scrub("key sk-ant-oat01-abc by ant", [["sk-ant-oat01-abc", "<TOKEN>"]], [], "ant")).toBe("key <TOKEN> by <USER>");
    expect(scrub("sk-ant-oat01-abc /home/ant/x ant", [], [], "ant")).toBe("<TOKEN> /home/<USER>/x <USER>");
    expect(scrub("/home/alice/x alice", [["/home/alice", "<HOME>"]], [], "alice")).toBe("<HOME>/x <USER>");
    expect(scrub("<TOKEN> <HOME> TOKEN", [], [], "TOKEN")).toBe("<TOKEN> <HOME> <USER>");
    expect(scrub("a ab", [], [], "ab")).toBe("a ab"); // under 3 chars
  });
  test("WR-05: host names are scrubbed whole-word; hostNames never lists localhost", () => {
    expect(scrub("runner Mac-12.local ps Mac-12 http://localhost:80 MAC-12x", [], [], "zz", ["Mac-12.local", "Mac-12", "localhost"])).toBe("runner <HOST> ps <HOST> http://<HOST>:80 MAC-12x");
    expect(hostNames().map((h) => h.toLowerCase())).not.toContain("localhost");
  });
  test("token and session_id", () => {
    expect(scrub("sk-ant-oat01-Ab_9-x", [])).toBe("<TOKEN>");
    expect(scrub('"session_id": "abc"', [])).toBe('"session_id":"<SESSION>"');
  });
  test("escaped once, escaped twice, munged; session id everywhere", () => {
    const root = "C:\\Users\\Jane Doe\\AppData\\Local\\Temp\\loadout-spike-Ab12";
    const home = "C:\\Users\\Jane Doe";
    const sid = "48c00904-1511-45ed-8508-4b856b8af4d8";
    const hook = JSON.stringify({ session_id: sid, transcript_path: `${root}\\cfg\\projects\\C--Users-Jane-Doe-AppData-Local-Temp-loadout-spike-Ab12-project\\${sid}.jsonl`, cwd: `${home}\\x` });
    const text = JSON.stringify({ cwd: `${root}\\project`, session_id: sid }) + "\n" + JSON.stringify({ stdin: hook }) + "\n";
    const out = scrub(text, [[root, "<SANDBOX>"], [home, "<HOME>"]]);
    for (const leak of ["Jane", "Ab12", sid]) expect(out).not.toContain(leak);
    expect(out).toContain('"session_id":"<SESSION>"');
    expect(out).toContain('\\"session_id\\":\\"<SESSION>\\"');
    expect(out).toContain("<SANDBOX>-project");
  });
  test("CLAUDE_CODE_SESSION_ID, ids from elsewhere, truncated UUID", () => {
    const sid = "b77f02a7-05e5-449f-9d94-9a2bdbf730ba";
    expect(scrub(`{"env":{"CLAUDE_CODE_SESSION_ID":"${sid}"}} /p/${sid}.jsonl`, [])).toBe('{"env":{"CLAUDE_CODE_SESSION_ID":"<SESSION>"}} /p/<SESSION>.jsonl');
    expect(scrub(`"promptHead": "/p/${sid.slice(0, 20)}"`, [], [sid])).toBe('"promptHead": "/p/<SESSION>"');
  });
});

describe("collectFixtures and readJsonl", () => {
  test("copies scrubbed, clears dest, missing src", async () => {
    const src = tmp();
    const dest = tmp();
    fs.writeFileSync(path.join(src, "a.jsonl"), "tok-SECRET-123\n");
    fs.writeFileSync(path.join(dest, "stale.txt"), "old");
    expect((await collectFixtures(src, dest, [["tok-SECRET-123", "<TOKEN>"]])).names).toEqual(["a.jsonl"]);
    expect(fs.readdirSync(dest)).toEqual(["a.jsonl"]);
    expect(fs.readFileSync(path.join(dest, "a.jsonl"), "utf8")).not.toContain("tok-SECRET-123");
    expect(await collectFixtures(path.join(src, "nope"), dest, [])).toEqual({ names: [], ids: [] });
  });
  test("a session id named in one file is scrubbed from its siblings", async () => {
    const src = tmp();
    const dest = tmp();
    const sid = "b3e48358-31b2-482d-8355-04033c717591";
    fs.writeFileSync(path.join(src, "p.hooks.jsonl"), JSON.stringify({ stdin: JSON.stringify({ session_id: sid }) }) + "\n");
    fs.writeFileSync(path.join(src, "p.mcp-calls.jsonl"), `{"method":"env","env":{"X":"${sid}"}}\n`);
    expect((await collectFixtures(src, dest, [])).ids).toEqual([sid]);
    for (const f of fs.readdirSync(dest)) expect(fs.readFileSync(path.join(dest, f), "utf8")).not.toContain(sid);
  });
  test("readJsonl", async () => {
    const d = tmp();
    const f = path.join(d, "x.jsonl");
    expect(await readJsonl(f)).toEqual([]);
    fs.writeFileSync(f, '{"a":1}\n\nnot json\n{"b":2}\n{"c"');
    expect(await readJsonl(f)).toEqual([{ a: 1 }, { b: 2 }]);
  });
});

describe("installProbe", () => {
  const mk = (addCode: number) => {
    const calls: any[] = [];
    const run: any = async (cmd: string, args: string[], opts: any) => {
      calls.push({ cmd, args, opts });
      if (args[1] === "add") return { code: addCode, stdout: "", stderr: addCode ? "bad" : "" };
      return { code: 0, stdout: "probe: x - ✓ Connected", stderr: "" };
    };
    return { calls, run };
  };
  test("writes settings, registers, lists, no token", async () => {
    const s = await createSandbox();
    try {
      const { calls, run } = mk(0);
      const r = await installProbe(s, "/x/probe", ["SessionStart"], realOs(), run);
      const txt = fs.readFileSync(path.join(s.cfg, "settings.json"), "utf8");
      expect(JSON.parse(txt)).toEqual(hookSettings("/x/probe", s.fixtures, ["SessionStart"]));
      expect(txt).not.toContain("OAUTH");
      expect(calls[0].cmd).toBe(claudeBin());
      expect(calls[1].cmd).toBe(claudeBin());
      expect(calls[0].args).toEqual(["mcp", "add", "--scope", "user", "--transport", "stdio", "probe", "--", "/x/probe", "mcp", "--dir", s.fixtures]);
      expect(calls[0].opts.os.cwd).toBe(s.project);
      expect(calls[0].opts.env).toEqual(sandboxEnv(s, process.platform));
      expect("CLAUDE_CODE_OAUTH_TOKEN" in calls[0].opts.env).toBe(false);
      expect(calls[1].args).toEqual(["mcp", "list"]);
      expect("CLAUDE_CODE_OAUTH_TOKEN" in calls[1].opts.env).toBe(false);
      expect(r.mcpList).toContain("Connected");
    } finally {
      await disposeSandbox(s);
    }
  });
  test("add failure rejects", async () => {
    const s = await createSandbox();
    try {
      const err = await installProbe(s, "/x/probe", [], realOs(), mk(1).run).catch((e) => e as Error);
      expect((err as Error).message).toContain("claude mcp add failed");
      expect((err as Error).message).toContain("bad");
    } finally {
      await disposeSandbox(s);
    }
  });
});

describe("claudeBin", () => {
  const os = (platform: any, homedir: string, env: Record<string, string> = {}) => ({ platform, env, homedir, cwd: "/" });
  test("default pinned path", () => {
    expect(claudeBin(os("linux", "/h"))).toBe("/h/.local/share/claude/versions/2.1.323");
  });
  test("env override, empty ignored", () => {
    expect(claudeBin(os("linux", "/h", { LOADOUT_CLAUDE_BIN: "/opt/cc" }))).toBe("/opt/cc");
    expect(claudeBin(os("linux", "/h", { LOADOUT_CLAUDE_BIN: "" }))).toBe("/h/.local/share/claude/versions/2.1.323");
  });
  test("win32 uses backslashes", () => {
    expect(claudeBin(os("win32", "C:\\Users\\u"))).toBe("C:\\Users\\u\\.local\\share\\claude\\versions\\2.1.323");
  });
});

describe("spike helpers", () => {
  test("sandboxEnv extra", () => {
    expect(sandboxEnv(sb, "linux", "t", { ENABLE_TOOL_SEARCH: "false" })).toMatchObject({ ENABLE_TOOL_SEARCH: "false", CLAUDE_CODE_OAUTH_TOKEN: "t" });
  });
  test("cmdHook and mcpHook", () => {
    expect(cmdHook("/p", "/d", "PreToolUse", { matcher: "Bash", args: ["--env-allow", "CLAUDE"] })).toEqual({ matcher: "Bash", hooks: [{ type: "command", command: "/p", args: ["hook", "PreToolUse", "--dir", "/d", "--env-allow", "CLAUDE"], timeout: 10 }] });
    expect("matcher" in cmdHook("/p", "/d", "Stop")).toBe(false);
    expect(mcpHook("_hook_prompt", { prompt: "${prompt}" })).toEqual({ hooks: [{ type: "mcp_tool", server: "probe", tool: "_hook_prompt", input: { prompt: "${prompt}" }, timeout: 5 }] });
  });
  test("installProbe with Settings and mcpArgs", async () => {
    const s = await createSandbox();
    try {
      const calls: string[][] = [];
      const run: any = async (_c: string, a: string[]) => (calls.push(a), { code: 0, stdout: "", stderr: "" });
      const settings = { hooks: { Stop: [mcpHook("t", {})] } };
      await installProbe(s, "/p", settings, realOs(), run, ["--tools", "100"]);
      expect(JSON.parse(fs.readFileSync(path.join(s.cfg, "settings.json"), "utf8"))).toEqual(settings);
      expect(calls[0]!.slice(-5)).toEqual(["mcp", "--dir", s.fixtures, "--tools", "100"]);
    } finally {
      await disposeSandbox(s);
    }
  });
  test("hookOut write and remove", async () => {
    const s = await createSandbox();
    try {
      const f = path.join(s.fixtures, "hook-out.Stop.json");
      await hookOut(s, "Stop", { a: 1 });
      expect(JSON.parse(fs.readFileSync(f, "utf8"))).toEqual({ a: 1 });
      await hookOut(s, "Stop", undefined);
      expect(fs.existsSync(f)).toBe(false);
      await hookOut(s, "Stop", undefined);
    } finally {
      await disposeSandbox(s);
    }
  });
  test("seedOnboarding merges", async () => {
    const s = await createSandbox();
    try {
      fs.writeFileSync(path.join(s.cfg, ".claude.json"), JSON.stringify({ mcpServers: { probe: {} }, projects: { "/other": { x: 1 } } }));
      await seedOnboarding(s);
      const j = JSON.parse(fs.readFileSync(path.join(s.cfg, ".claude.json"), "utf8"));
      expect(j.mcpServers).toEqual({ probe: {} });
      expect(j.projects["/other"]).toEqual({ x: 1 });
      expect(j.hasCompletedOnboarding).toBe(true);
      expect(j.theme).toBe("dark");
      expect(j.projects[fs.realpathSync(s.project)].hasTrustDialogAccepted).toBe(true);
    } finally {
      await disposeSandbox(s);
    }
  });
  test("saveSession per prefix", async () => {
    const s = await createSandbox();
    try {
      fs.writeFileSync(path.join(s.fixtures, "hooks.jsonl"), '{"n":1}\n');
      const r: any = { lines: ["a", "b"], stderr: "e", arrivals: [1, 2] };
      const a = await saveSession(s, "a", r);
      expect(a.hookCalls).toEqual([{ n: 1 }]);
      expect(a.mcpCalls).toEqual([]);
      expect(fs.readFileSync(path.join(s.fixtures, "a.stream.jsonl"), "utf8")).toBe("a\nb");
      expect(fs.existsSync(path.join(s.fixtures, "a.hooks.jsonl"))).toBe(true);
      expect(fs.existsSync(path.join(s.fixtures, "hooks.jsonl"))).toBe(false);
      const b = await saveSession(s, "b", r);
      expect(b).toEqual({ mcpCalls: [], hookCalls: [] });
    } finally {
      await disposeSandbox(s);
    }
  });
});

test("gitProject: identity, then init/add/commit in the project", async () => {
  const s = await createSandbox();
  try {
    const calls: any[] = [];
    const run: any = async (cmd: string, args: string[], opts: any) => (calls.push({ cmd, args, opts }), { code: 0, stdout: "", stderr: "" });
    await gitProject(s, realOs(), run);
    expect(fs.readFileSync(path.join(s.home, ".gitconfig"), "utf8")).toContain("loadout-spike");
    expect(fs.readFileSync(path.join(s.home, ".gitconfig"), "utf8")).toContain("[core]\n\tautocrlf = false");
    expect(calls.map((c) => c.args)).toEqual([["init"], ["add", "-A"], ["commit", "-m", "init"]]);
    expect(calls.every((c) => c.cmd === "git" && c.opts.os.cwd === s.project)).toBe(true);
    const bad: any = async () => ({ code: 1, stdout: "", stderr: "x" });
    await expect(gitProject(s, realOs(), bad)).rejects.toThrow("harness: git init failed");
  } finally {
    await disposeSandbox(s);
  }
});
