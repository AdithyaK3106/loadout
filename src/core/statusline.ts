import { type Os, realOs, resolvePaths } from "../platform/paths";
import { pidAlive as alive } from "../platform/proc";
import { killTree, startProcess } from "../platform/spawn";
import { detectCharset } from "../platform/term";
import { isOff, readControls } from "./controls";
import { loadSession, type SessionState } from "./state/session";

const MAX = 120;
const WRAP_MS = 300;
const short = (id: string) => id.split("/").pop()!;
const pct = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? `${Math.round(v)}%` : undefined);

// Segments are dropped from the right until the line fits (§8.11). "lo" itself is never dropped.
export function renderStatus(input: unknown, s: SessionState | undefined, o: { ascii: boolean; alive: (pid: number) => boolean }): string {
  const i = (input ?? {}) as { context_window?: { used_percentage?: unknown }; rate_limits?: { five_hour?: { used_percentage?: unknown } } };
  const sep = o.ascii ? " | " : " │ ";
  const warn = o.ascii ? "!" : "⚠";
  const usage = [pct(i.context_window?.used_percentage) && `ctx ${pct(i.context_window?.used_percentage)}`, pct(i.rate_limits?.five_hour?.used_percentage) && `5h ${pct(i.rate_limits?.five_hour?.used_percentage)}`].filter(Boolean).join(" · ");
  if (s && !o.alive(s.gateway_pid)) return `lo ${warn} offline`;
  const seg: string[] = [];
  const p = s?.last_plan;
  const names = s ? [...s.active.skills, ...(s.active.agents ?? []), ...(s.active.modes ?? [])].map(short) : [];
  seg.push(p ? p.tier : s?.needs_scout ? "routing" : "idle");
  if (names.length) seg.push(names.length > 3 ? `${names.slice(0, 3).join(" · ")} +${names.length - 3}` : names.join(" · "));
  const issue = p?.fallback ? "scout fallback" : p?.warnings.some((w) => w.startsWith("integrity")) ? "integrity" : undefined;
  if (issue) seg.push(`${warn} ${issue}`);
  if (usage) seg.push(usage);
  let line = `lo ${seg.join(sep)}`;
  while (line.length > MAX && seg.length > 1) {
    seg.pop();
    line = `lo ${seg.join(sep)}`;
  }
  return line.slice(0, MAX);
}

// Runs the user's own status-line command with the same stdin; its first line comes back, or "" on any failure or timeout.
export async function runWrapped(cmd: string, stdin: string, os: Os = realOs(), ms = WRAP_MS): Promise<string> {
  const win = os.platform === "win32";
  let child;
  try {
    child = startProcess(win ? os.env.ComSpec || "cmd.exe" : "/bin/sh", win ? ["/d", "/s", "/c", cmd] : ["-c", cmd], { os, env: Object.fromEntries(Object.entries(os.env).filter((e): e is [string, string] => typeof e[1] === "string")) }); // the user's own command gets their whole environment
  } catch {
    return "";
  }
  return new Promise<string>((resolve) => {
    let out = "";
    const done = (v: string) => {
      clearTimeout(timer);
      resolve(v);
    };
    const timer = setTimeout(() => {
      if (child.pid) void killTree(child.pid, os).catch(() => {});
      done("");
    }, ms);
    child.stdout!.setEncoding("utf8").on("data", (d) => (out += d));
    child.stdout!.on("error", () => {});
    child.on("error", () => done(""));
    child.on("close", (code) => done(code === 0 ? (out.split(/\r?\n/)[0] ?? "").trim() : ""));
    child.stdin!.on("error", () => {});
    child.stdin!.end(stdin);
  });
}

// Never throws: any failure prints "lo ?".
export async function statusline(args: string[], stdin: string, os: Os = realOs()): Promise<string> {
  try {
    const wrapAt = args.indexOf("--wrap");
    const wrap = wrapAt >= 0 ? args[wrapAt + 1] : undefined;
    let input: unknown = {};
    try {
      input = JSON.parse(stdin || "{}");
    } catch {}
    const sid = (input as { session_id?: unknown }).session_id;
    const { home, project } = resolvePaths(os);
    // The user's command starts first and runs while we read the session file.
    const controlsP = readControls(home);
    const wrapped = wrap ? runWrapped(wrap, stdin, os) : Promise.resolve("");
    let s: SessionState | undefined;
    if (typeof sid === "string") {
      const loaded = await loadSession(home, sid, project, 0).catch(() => undefined);
      // loadSession gives a blank state for a missing file; gateway_pid 0 marks "no real session yet".
      s = loaded && loaded.gateway_pid !== 0 ? loaded : undefined;
    }
    const off = isOff(await controlsP, project);
    const ours = off ? "lo off" : renderStatus(input, s, { ascii: detectCharset(os) === "ascii", alive });
    const theirs = await wrapped;
    return theirs ? `${theirs} ${ours}` : ours;
  } catch {
    return "lo ?";
  }
}
