import { chmod, copyFile, mkdir } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { writeFileAtomic } from "../../src/platform/fsx";
import { readJsonl } from "./harness/fixtures";
import { installProbe, sandboxEnv, type Settings } from "./harness/sandbox";
import { runSession } from "./harness/session";
import { hostProbe, type RunOutcome, type Spike } from "./harness/spike";

type Rec = Record<string, unknown>;

const EVENT = "UserPromptSubmit";
const VERDICT_VARIANTS = ["exec-space", "exec-meta", "shell-quoted"];
const WIN_ONLY = ["exec-cmd", "shell-cmd", "ps-quoted"];
// Exec args with a space, both quote kinds, `$` and `&`: must reach the probe byte-exact.
export const TRICKY = ["a b", `q"uote`, "s'q", "$x", "a&b"];

const same = (a: unknown, b: string[]) => Array.isArray(a) && a.length === b.length && a.every((x, i) => x === b[i]);

export function judge(i: { platform: NodeJS.Platform; hookCalls: Rec[]; intended: Record<string, string[]> }): RunOutcome {
  const variants: Record<string, unknown> = {};
  const exact = new Set<string>();
  for (const [v, want] of Object.entries(i.intended)) {
    if (i.platform !== "win32" && WIN_ONLY.includes(v)) {
      variants[v] = "n/a (platform)";
      continue;
    }
    const h = i.hookCalls.find((r) => r.tag === v);
    const argvExact = !!h && same(h.argv, want);
    if (argvExact) exact.add(v);
    variants[v] = { ran: !!h, argvExact, shell: h ? { msystem: h.msystem ?? null, shell: h.shell ?? null } : null };
  }
  const failed = VERDICT_VARIANTS.filter((v) => !exact.has(v));
  const notes: string[] = [];
  const numbers: Record<string, unknown> = {
    variants,
    controls: Object.fromEntries(["exec-cmd", "shell-unquoted", "shell-cmd", "ps-quoted"].filter((v) => v in variants).map((v) => [v, variants[v]])),
  };
  if (failed.length) {
    notes.push(`variants failed: ${failed.join(", ")}`);
    numbers.fallback = exact.has("fallback-path") ? "go" : "not proven";
    if (!exact.has("fallback-path")) notes.push("fallback not proven (D-10)");
  }
  return { verdict: failed.length ? "no-go" : "go", notes, numbers };
}

export const s12: Spike = {
  id: "S12",
  fallback: "install to a path without spaces and call the probe by PATH name only (D-10)",
  async prepare() {
    return { probe: await hostProbe(), numbers: {} };
  },
  async runOnce({ sb, probe, token }) {
    const win = process.platform === "win32";
    const ext = win ? ".exe" : "";
    const dirs = {
      space: join(sb.root, "bin", "dir with spaces"),
      quote: join(sb.root, "bin", "o'brien dir"),
      meta: join(sb.root, "bin", `a&b (x) ${win ? "%USERPROFILE% " : ""}^! $x ;`),
      fallback: join(sb.root, "bin", "fallback"),
    };
    for (const d of Object.values(dirs)) {
      await mkdir(d, { recursive: true });
      await copyFile(probe, join(d, `probe${ext}`));
      await chmod(join(d, `probe${ext}`), 0o755);
    }
    const exe = (d: string) => join(d, `probe${ext}`);
    const shim = join(dirs.space, "probe.cmd");
    if (win) await writeFileAtomic(shim, '@"%~dp0probe.exe" %*\r\n');

    const base = (v: string) => ["hook", EVENT, "--dir", sb.fixtures, "--tag", v];
    const intended: Record<string, string[]> = {};
    const entries: unknown[] = [];
    const exec = (v: string, command: string) => {
      const args = [...base(v), "--note", ...TRICKY];
      intended[v] = args;
      entries.push({ hooks: [{ type: "command", command, args, timeout: 10 }] });
    };
    const shell = (v: string, command: string, want: string[], extra: Rec = {}) => {
      intended[v] = want;
      entries.push({ hooks: [{ type: "command", command, timeout: 10, ...extra }] });
    };
    exec("exec-space", exe(dirs.space));
    exec("exec-meta", exe(dirs.meta));
    exec("fallback-path", "probe");
    const q = (p: string) => `"${p}"`;
    const noteQ = `--note "a b"`;
    const quotedWant = [...base("shell-quoted"), "--note", "a b"];
    const tail = (v: string) => `hook ${EVENT} --dir ${q(sb.fixtures)} --tag ${v} ${noteQ}`;
    shell("shell-quoted", `${q(exe(dirs.space))} ${tail("shell-quoted")}`, quotedWant);
    // negative control: unquoted spaced path cannot run
    shell("shell-unquoted", `${exe(dirs.space)} ${tail("shell-unquoted")}`, [...base("shell-unquoted"), "--note", "a b"]);
    if (win) {
      exec("exec-cmd", shim);
      shell("shell-cmd", `${q(shim)} ${tail("shell-cmd")}`, [...base("shell-cmd"), "--note", "a b"]);
      shell("ps-quoted", `& ${q(exe(dirs.space))} ${tail("ps-quoted")}`, [...base("ps-quoted"), "--note", "a b"], { shell: "powershell" });
    }
    const settings: Settings = { hooks: { [EVENT]: entries } };
    await installProbe(sb, probe, settings);
    const env = sandboxEnv(sb, process.platform, token, { PATH: `${dirs.fallback}${delimiter}${process.env.PATH ?? ""}` });
    const s = await runSession({ env, cwd: sb.project, turns: ["Reply with only: ok"] });
    await writeFileAtomic(join(sb.fixtures, "stream.jsonl"), s.lines.join("\n"));
    await writeFileAtomic(join(sb.fixtures, "stderr.txt"), s.stderr);
    if (s.timedOut) throw new Error("harness: session timed out");
    const last = s.results[s.results.length - 1];
    if (!last) throw new Error("harness: no result event");
    if (last.is_error === true) throw new Error(`harness: session is_error (${String(last.subtype)})`);
    const hookCalls = await readJsonl(join(sb.fixtures, "hooks.jsonl"));
    const o = judge({ platform: process.platform, hookCalls, intended });
    return { ...o, numbers: { ...o.numbers, costUsd: last.total_cost_usd } };
  },
};
