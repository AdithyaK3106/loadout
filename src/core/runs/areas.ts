import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { PhaseKind } from "../types";

// ARCH §9.2 write_scope, resolved from path shapes (a project profile can refine this later).
export type Area = "src" | "tests" | "docs" | "run" | "git";

const TEST_DIR = /(^|\/)(tests?|spec|__tests__|__mocks__|__snapshots__|e2e|testdata|fixtures|[^/]*\.tests?)(\/|$)/i;
const TEST_FILE = /(^|\/)(test_[^/]*|[^/]*_test\.[a-z]+|[^/]*\.(test|spec)\.[a-z]+|conftest\.py|pytest\.ini|(jest|vitest|playwright)\.config\.[a-z]+)$/i;
const DOC_FILE = /\.(md|mdx|rst)$/i;

export function classify(rel: string): Area {
  const p = rel.split(sep).join("/");
  const first = (p.split("/")[0] ?? "").toLowerCase(); // macOS and Windows folders are not case-sensitive
  if (first === ".git") return "git";
  if (first === ".loadout") return "run";
  if (TEST_DIR.test(p) || TEST_FILE.test(p)) return "tests";
  if (p.startsWith("docs/") || p.startsWith("report/") || DOC_FILE.test(p)) return "docs";
  return "src";
}

// Which areas a phase kind may write (read-only kinds and the main-session architecture phase get none or the run folder only).
const WRITE: Partial<Record<PhaseKind, Area[]>> = {
  code: ["src", "tests", "run"],
  tests: ["tests", "run"],
  fix: ["src", "tests", "docs", "run"],
  report: ["docs", "run"],
  architecture: ["run", "docs"],
  bughunt: [],
  research: [],
};
export const allowedAreas = (kind: PhaseKind): Area[] | undefined => WRITE[kind]; // undefined: no restriction (task, mechanical)

// The file a write tool targets, relative to the project; undefined if it leaves the project. Existing parents are resolved so a link cannot lead out.
export function targetOf(projectDir: string, toolInput: unknown): { rel?: string; outside?: true } | undefined {
  const i = (toolInput && typeof toolInput === "object" ? toolInput : {}) as Record<string, unknown>;
  const f = [i.file_path, i.notebook_path, i.path].find((x) => typeof x === "string" && x) as string | undefined;
  if (!f) return undefined;
  const root = safeReal(resolve(projectDir));
  const abs = resolve(root, f);
  const real = leafReal(abs, root);
  const rel = relative(root, real);
  return rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel) ? { outside: true } : { rel };
}

// The final component too: a link inside the project that points out must not hide where the write really lands.
export function leafReal(abs: string, root: string): string {
  try {
    if (lstatSync(abs).isSymbolicLink()) return safeReal(resolve(dirname(abs), readlinkSync(abs)));
    return safeReal(abs);
  } catch {
    return join(safeReal(dirname(abs)), basename(abs));
  }
}

function safeReal(p: string): string {
  let cur = p;
  const tail: string[] = [];
  for (let i = 0; i < 64; i++) {
    try {
      return join(realpathSync.native(cur), ...tail.reverse());
    } catch {
      const up = dirname(cur);
      if (up === cur) return p;
      tail.push(basename(cur));
      cur = up;
    }
  }
  return p;
}

export const WRITE_TOOLS = /^(Edit|Write|MultiEdit|NotebookEdit)$/;
export const looksLikeTestRun = startsWithRunner;

// Best effort for shell commands: files a command writes through redirects, tee, sed -i, touch, rm, mkdir, cp, mv, install.
// It cannot see inside `python -c` or a script; that is a known gap, said in the docs.
// Bodies of allowlisted data heredocs (cat/tee into a file, commit messages) are dropped first (bench: a `>` in a script body read as a write target).
// Relative targets stay relative: the caller resolves them against the project and does not follow `cd`.
export function bashTargets(command: string): string[] {
  // DOGFOOD #20: quoted text (a `bun -e` script) is masked, so a `;`, `>` or `touch` inside it is not read as shell; a quoted file name is restored.
  const quoted: string[] = [];
  const cmd = dropHeredocBodies(command).replace(/"[^"]*"|'[^']*'/g, (q) => `"\u0001${quoted.push(q) - 1}"`);
  const out: string[] = [];
  const word = String.raw`("[^"]+"|'[^']+'|[^\s;&|<>()]+)`;
  const add = (w: string | undefined) => {
    const t = (w ?? "").replace(/^"\u0001(\d+)"$/, (_, i) => quoted[Number(i)]!).replace(/^["']|["']$/g, "");
    if (t && !t.startsWith("&") && !t.startsWith("-") && t !== "/dev/null" && !/^\/dev\/(stdout|stderr|tty)$/.test(t)) out.push(t); // a target with `$` is kept: the guard cannot verify it
  };
  for (const m of cmd.matchAll(new RegExp(String.raw`(?:^|[^<>0-9&=])\d?>{1,2}(?!=)\|?\s*${word}`, "g"))) add(m[1]);
  for (const m of cmd.matchAll(new RegExp(String.raw`\btee\b((?:\s+-[a-z]+)*)\s+${word}`, "g"))) add(m[2]);
  // A pipeline stage is its own command; redirection words are not arguments (a `> file` target is read by the redirect scan above).
  for (const seg of cmd.split(/&&|\|\||;|\n|\|/)) {
    const raw = seg.trim().match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
    const toks: string[] = [];
    for (let n = 0; n < raw.length; n++) {
      if (/^(\d*|&)(>>?|<)$/.test(raw[n]!)) n++;
      else if (!/^(\d*|&)(>>?|<)/.test(raw[n]!)) toks.push(raw[n]!);
    }
    const i = toks.findIndex((t) => /^(sed|perl)$/.test(t));
    if (i >= 0 && toks.slice(i + 1).some((t) => /^-[A-Za-z]*i/.test(t)) && toks.length > i + 1) {
      // every file argument; -e/-f (and --expression/--file) consume the next token as script; an empty -i suffix ('') is not a file
      const un = (t: string) => t.replace(/^"\u0001(\d+)"$/, (_, n) => quoted[Number(n)]!).replace(/^["']|["']$/g, "");
      const args = toks.slice(i + 1);
      const takesScript = (t: string) => /^-[A-Za-z]*[ef]$/.test(t) || /^--(expression|file)$/.test(t);
      let needScript = !args.some(takesScript);
      for (let n = 0; n < args.length; n++) {
        const t = args[n]!;
        if (takesScript(t)) n++;
        else if (t.startsWith("-") || un(t) === "") continue;
        else if (needScript) needScript = false;
        else add(t);
      }
    }
    const j = toks.findIndex((t) => /^(touch|rm|mkdir|rmdir|truncate)$/.test(t));
    if (j >= 0) for (const t of toks.slice(j + 1)) add(t);
    const k = toks.findIndex((t) => /^(cp|mv|install|ln)$/.test(t));
    if (k >= 0) {
      // cp/install/ln only write the destination (last word or -t DIR); mv also removes its sources
      const args = toks.slice(k + 1);
      const words = args.filter((t) => !t.startsWith("-"));
      const ti = args.findIndex((t) => /^(-t|--target-directory)$/.test(t));
      const dir = ti >= 0 ? args[ti + 1] : args.find((t) => t.startsWith("--target-directory="))?.slice(19);
      if (toks[k] === "mv") for (const t of words) add(t);
      else add(dir ?? words.at(-1));
    }
  }
  return [...new Set(out)];
}

// Allowlist, not a bash parser: only these whole-line shapes have a data body (file text or a commit message).
// Any other line with << keeps its body checked; over-reporting only makes the phase retry with the Write tool.
const PLAIN = String.raw`[^\s'"` + "`" + String.raw`\\$;&|<>(){}#]+`;
const DELIM = String.raw`<<-?\s*(?:'[A-Za-z_][\w.-]*'|"[A-Za-z_][\w.-]*"|[A-Za-z_][\w.-]*)`;
const DATA_HEREDOC = new RegExp(
  String.raw`^\s*(?:cd\s+${PLAIN}\s*(?:&&|;)\s*)?(?:` +
    String.raw`cat\s*>>?\s*${PLAIN}\s*${DELIM}|cat\s*${DELIM}\s*>>?\s*${PLAIN}|tee(?:\s+-a)?\s+${PLAIN}\s*${DELIM}(?:\s*>\s*/dev/null)?|` +
    String.raw`(?:git|gh)\s(?:[^'"` + "`" + String.raw`\\$;&|#(){}<>]|"[^"` + "`" + String.raw`\\$]*"|'[^']*')*?(?:-m|--body)\s+"\$\(cat\s*<<-?\s*'[A-Za-z_][\w.-]*'` +
    String.raw`)\s*$`,
);
// Text before an allowlisted line must leave bash outside any quote, substitution or other heredoc.
const UNCLEAR = /['"`\\#(){}]|<<|\$\[/;

function dropHeredocBodies(cmd: string): string {
  const keep: string[] = [];
  let end = "";
  let expands = false;
  let clear = true;
  for (const line of cmd.split("\n")) {
    if (end) {
      // Ends leniently (leading tabs, trailing spaces): ending early only means more text is checked.
      if (line.replace(/^\t+/, "").trimEnd() === end) end = "";
      // An unquoted delimiter runs $(…) and `…`, which may span lines; a trailing \ joins lines, which may form the delimiter.
      else if (expands && /\\\r?$|\$\(|`/.test(line)) {
        keep.push(line);
        [end, clear] = ["", false]; // the rest is checked as commands
      }
      continue;
    }
    keep.push(line);
    if (clear && DATA_HEREDOC.test(line)) {
      const m = [...line.matchAll(/<<-?\s*(['"]?)([A-Za-z_][\w.-]*)\1/g)].pop()!;
      [end, expands] = [m[2]!, !m[1]];
    } else if (UNCLEAR.test(line)) clear = false;
  }
  return keep.join("\n");
}

// A failing test command starts with a runner (so `which pytest` or `grep -r pytest .` do not count).
const RUNNER = String.raw`(pytest|py\.test|python[0-9.]* -m (pytest|unittest)|jest|vitest|mocha|rspec|phpunit|go test|cargo test|dotnet test|mvn(?:w)? (?:-\S+ )*test|(?:\./)?gradlew? (?:-\S+ )*test|ctest|make (?:check|test)|bun (?:run )?test|(?:npm|pnpm|yarn)(?: run)? test|deno test|swift test|npx (?:playwright|jest|vitest) test?)\b`;
const RUNNER_AT_START = new RegExp(`^${RUNNER}`);
export function startsWithRunner(cmd: string, extra: string[] = []): boolean {
  return cmd.split(/&&|\|\||;|\n|\|/).some((seg) => {
    const t = seg.trim().replace(/^(?:cd\s+\S+\s*&&\s*)/, "").replace(/^(?:[A-Z_][A-Z0-9_]*=\S*\s+)+/, "").replace(/^(?:time|command|exec)\s+/, "");
    return RUNNER_AT_START.test(t) || extra.some((c) => c && t.startsWith(c));
  });
}
