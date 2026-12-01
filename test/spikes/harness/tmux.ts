import { rm } from "node:fs/promises";
import { runToEnd } from "../../../src/platform/spawn";
import { claudeBin, live } from "./sandbox";

export const TUI_READY = "? for shortcuts";

export interface TmuxDeps { run: typeof runToEnd; sleep: (ms: number) => Promise<void>; platform: NodeJS.Platform }
export const tmuxDeps: TmuxDeps = { run: runToEnd, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), platform: process.platform };

export interface Tui {
  name: string;
  capture(): Promise<string>;
  type(text: string): Promise<void>;
  waitFor(check: () => boolean | Promise<boolean>, timeoutMs: number, label: string): Promise<void>;
  stop(): Promise<void>;
}

// The token rides only in the env of the first tmux call (the new server inherits it); never argv, never `tmux -e` (T-03-10).
export async function startTui(o: { cwd: string; env: Record<string, string>; command?: string[] }, deps: TmuxDeps = tmuxDeps): Promise<Tui> {
  if (deps.platform === "win32") throw new Error("tmux driver not available on win32");
  const name = "lo3-" + crypto.randomUUID().replace(/-/g, "").slice(0, 12);
  const t = (args: string[], env?: Record<string, string>) => deps.run("tmux", ["-L", name, ...args], env ? { env } : {});
  // tmux runs a lone command through sh -c (a space in the path splits it); 2+ argv elements are exec'd directly. Haiku matches baseArgs.
  const r = await t(["-f", "/dev/null", "new-session", "-d", "-s", "s", "-x", "120", "-y", "40", "-c", o.cwd, ...(o.command ?? [claudeBin(), "--model", "haiku"])], o.env);
  if (r.code !== 0) {
    await t(["kill-server"]).catch(() => {});
    throw new Error(`harness: tmux new-session failed (exit ${r.code}): ${r.stderr}`);
  }
  const tui: Tui = {
    name,
    async capture() {
      return (await t(["capture-pane", "-p", "-J", "-t", "s", "-S", "-"])).stdout;
    },
    async type(text) {
      await t(["send-keys", "-t", "s", "-l", text]);
      await deps.sleep(300); // lets the TUI take the text before Enter
      await t(["send-keys", "-t", "s", "Enter"]);
    },
    async waitFor(check, timeoutMs, label) {
      for (let waited = 0; ; waited += 200) {
        if (await check()) return;
        if (waited >= timeoutMs) throw new Error(`harness: tmux wait timed out: ${label}`);
        await deps.sleep(200);
      }
    },
    async stop() {
      live.delete(tui.stop);
      try {
        // kill-server leaves the dead socket file behind, so look it up first and remove it.
        const sock = (await t(["display-message", "-p", "#{socket_path}"])).stdout.trim();
        await t(["kill-server"]);
        if (sock) await rm(sock, { force: true });
      } catch {} // already gone is fine
    },
  };
  live.add(tui.stop); // the server holds the token in its env until killed
  return tui;
}

// Auto mode (the 2.1.323 default here) replaces the "? for shortcuts" footer with "auto mode on", so accept both.
const READY_RE = /\? for shortcuts|auto mode on/;
const scrubPane = (t: string): string => {
  const names = [process.env.USER, process.env.USERNAME, process.env.HOME, process.env.COMPUTERNAME].filter((n): n is string => !!n && n.length > 2);
  return names.reduce((a, n) => a.replaceAll(n, "<X>"), t).replace(/sk-ant-\S+/g, "<TOKEN>");
};

export async function waitReady(t: Tui, timeoutMs = 30000): Promise<void> {
  try {
    await t.waitFor(async () => {
      const s = await t.capture();
      return READY_RE.test(s) && !s.includes("Welcome to Claude Code");
    }, timeoutMs, "tui ready");
  } catch (e) {
    const pane = scrubPane(await t.capture().catch(() => "")).trimEnd().split("\n").slice(-25).join("\n");
    throw new Error(`${(e as Error).message}\n--- pane (last 25 lines) ---\n${pane}`);
  }
}
