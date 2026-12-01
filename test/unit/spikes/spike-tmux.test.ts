import { afterEach, describe, expect, test } from "bun:test";
import { claudeBin, live } from "../../spikes/harness/sandbox";
import { startTui, waitReady, TUI_READY, type TmuxDeps } from "../../spikes/harness/tmux";

const mk = (over: { code?: number; stdout?: string } = {}, platform: NodeJS.Platform = "linux") => {
  const calls: { cmd: string; args: string[]; opts: any }[] = [];
  const run: any = async (cmd: string, args: string[], opts: any) => {
    calls.push({ cmd, args, opts });
    const isNew = args.includes("new-session");
    return { code: isNew ? (over.code ?? 0) : 0, stdout: args.includes("capture-pane") ? (over.stdout ?? "") : "", stderr: over.code ? "boom" : "" };
  };
  const deps: TmuxDeps = { run, sleep: async () => {}, platform };
  return { calls, deps };
};
const TOKEN = "tok-SECRET-123";

// Tests that never call tui.stop() must not leak entries into later files' `live` checks.
afterEach(async () => {
  for (const stop of [...live]) await stop().catch(() => {});
  live.clear();
});

describe("tmux driver", () => {
  test("new-session argv, env only on first call, no token in argv", async () => {
    const { calls, deps } = mk();
    const tui = await startTui({ cwd: "/w", env: { CLAUDE_CODE_OAUTH_TOKEN: TOKEN }, command: ["claude", "--x"] }, deps);
    await tui.type("hi");
    await tui.capture();
    await tui.stop();
    const name = calls[0]!.args[1]!;
    expect(name).toMatch(/^lo3-[0-9a-f]{8,}$/);
    expect(calls[0]!.cmd).toBe("tmux");
    expect(calls[0]!.args).toEqual(["-L", name, "-f", "/dev/null", "new-session", "-d", "-s", "s", "-x", "120", "-y", "40", "-c", "/w", "claude", "--x"]);
    expect(calls[0]!.opts.env.CLAUDE_CODE_OAUTH_TOKEN).toBe(TOKEN);
    expect(calls.slice(1).every((c) => c.opts.env === undefined)).toBe(true);
    expect(JSON.stringify(calls.map((c) => c.args))).not.toContain(TOKEN);
    expect(calls.map((c) => c.args.slice(2).join(" "))).toEqual([
      "-f /dev/null new-session -d -s s -x 120 -y 40 -c /w claude --x",
      "send-keys -t s -l hi",
      "send-keys -t s Enter",
      "capture-pane -p -J -t s -S -",
      "display-message -p #{socket_path}",
      "kill-server",
    ]);
  });
  test("default command is exec'd directly (2+ argv), not through sh -c", async () => {
    const { calls, deps } = mk();
    const tui = await startTui({ cwd: "/w", env: {} }, deps);
    expect(calls[0]!.args.slice(-3)).toEqual([claudeBin(), "--model", "haiku"]);
    expect(live.has(tui.stop)).toBe(true); // the signal handler can kill the server
    await tui.stop();
    expect(live.has(tui.stop)).toBe(false);
  });
  test("capture returns stdout; waitReady", async () => {
    const { deps } = mk({ stdout: `x ${TUI_READY}` });
    const tui = await startTui({ cwd: "/w", env: {} }, deps);
    expect(await tui.capture()).toContain(TUI_READY);
    await waitReady(tui, 1000);
  });
  test("waitReady rejects the welcome screen", async () => {
    const { deps } = mk({ stdout: `Welcome to Claude Code ${TUI_READY}` });
    const tui = await startTui({ cwd: "/w", env: {} }, deps);
    await expect(waitReady(tui, 400)).rejects.toThrow("harness: tmux wait timed out: tui ready");
  });
  test("waitReady accepts the auto-mode footer", async () => {
    const { deps } = mk({ stdout: "x auto mode on (shift+tab to cycle)" });
    const tui = await startTui({ cwd: "/w", env: {} }, deps);
    await waitReady(tui, 1000);
  });
  test("waitReady timeout carries the scrubbed pane text", async () => {
    const { deps } = mk({ stdout: `Welcome to Claude Code\nkey sk-ant-abc123 ${process.env.USER ?? "nouserxyz"}` });
    const tui = await startTui({ cwd: "/w", env: {} }, deps);
    const err = await waitReady(tui, 400).catch((e) => String(e));
    expect(err).toContain("Welcome to Claude Code");
    expect(err).toContain("<TOKEN>");
    expect(err).not.toContain("sk-ant-abc123");
  });
  test("waitFor polls then times out", async () => {
    const { deps } = mk();
    const tui = await startTui({ cwd: "/w", env: {} }, deps);
    let n = 0;
    await tui.waitFor(() => ++n >= 3, 5000, "x");
    expect(n).toBe(3);
    await expect(tui.waitFor(() => false, 1000, "never")).rejects.toThrow(/^harness: tmux wait timed out: never/);
  });
  test("stop never throws", async () => {
    const { deps } = mk();
    const tui = await startTui({ cwd: "/w", env: {} }, deps);
    deps.run = (async () => { throw new Error("gone"); }) as any;
    await tui.stop();
  });
  test("new-session failure and win32", async () => {
    await expect(startTui({ cwd: "/w", env: {} }, mk({ code: 1 }).deps)).rejects.toThrow("harness: tmux new-session failed");
    await expect(startTui({ cwd: "/w", env: {} }, mk({}, "win32").deps)).rejects.toThrow("tmux driver not available on win32");
  });
});
