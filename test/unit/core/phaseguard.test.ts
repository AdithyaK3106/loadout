import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { allowedAreas, bashTargets, classify, looksLikeTestRun, targetOf } from "../../../src/core/runs/areas";
import { phaseGuard } from "../../../src/core/runs/phaseguard";
import type { PhaseState } from "../../../src/core/runs/store";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const proj = () => { const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pg-"))); dirs.push(d); return d; };
const phase = (kind: string, extra: Partial<PhaseState> = {}) => ({ key: "p1", kind, red: false, handoff: { path: ".loadout/runs/r1/code.md", required_sections: [] }, ...extra }) as unknown as PhaseState;
const g = (tool: string, file: string, ph: PhaseState, o: { profile?: string; runner?: boolean; dir?: string } = {}) =>
  phaseGuard(tool, { file_path: file }, { projectDir: o.dir ?? "/proj", phase: ph, runId: "r1", profile: o.profile, hasTestRunner: o.runner ?? false });

test("classify: tests, docs, run folder, git, everything else is source", () => {
  expect(classify("src/a.ts")).toBe("src");
  for (const t of ["tests/a.py", "test/x/y.ts", "src/a.test.ts", "pkg/b_test.go", "test_utils.py", "__tests__/a.js", "src/a.spec.js"]) expect(classify(t), t).toBe("tests");
  for (const d of ["README.md", "docs/a.html", "guide.rst"]) expect(classify(d), d).toBe("docs");
  for (const f of ["requirements.txt", "CMakeLists.txt"]) expect(classify(f), f).toBe("src");
  for (const t of ["conftest.py", "pytest.ini", "jest.config.js", "testdata/a.json", "__mocks__/b.js", "Foo.Tests/x.cs", "tests/fixtures/a"]) expect(classify(t), t).toBe("tests");
  expect(classify(".Git/hooks/pre-commit")).toBe("git");
  expect(classify(".LOADOUT/x")).toBe("run");
  expect(classify(".loadout/runs/r1/code.md")).toBe("run");
  expect(classify(".git/config")).toBe("git");
  expect(classify("latest/a.py")).toBe("src"); // "test" inside a word is not a tests folder
});

test("write areas per phase kind", () => {
  expect(g("Write", "/proj/src/a.ts", phase("code")).kind).toBe("none");
  expect(g("Write", "/proj/tests/a.ts", phase("code")).kind).toBe("none");
  const bad = g("Write", "/proj/README.md", phase("code"));
  expect(bad).toMatchObject({ kind: "deny" });
  expect((bad as { reason: string }).reason).toContain("outside phase write area");
  expect(g("Edit", "/proj/src/a.ts", phase("tests")).kind).toBe("deny");
  expect(g("Edit", "/proj/tests/a.ts", phase("tests")).kind).toBe("none");
  expect(g("Write", "/proj/.loadout/runs/r1/p1-findings.md", phase("tests", { handoff: { path: ".loadout/runs/r1/p1-findings.md", required_sections: [] } as never })).kind).toBe("none");
  expect(g("Write", "/proj/.loadout/runs/r1/code.md", phase("code")).kind).toBe("none"); // its own handoff
  expect(g("Write", "/proj/docs/r.md", phase("report")).kind).toBe("none");
  expect(g("Write", "/proj/src/a.ts", phase("report")).kind).toBe("deny");
  for (const k of ["bughunt", "research"]) expect(g("Write", "/proj/src/a.ts", phase(k)).kind, k).toBe("deny");
  expect(g("Write", "/proj/src/a.ts", phase("task")).kind).toBe("none"); // no restriction
  expect(g("Read", "/proj/src/a.ts", phase("bughunt")).kind).toBe("none");
  expect(g("Bash", "/proj/src/a.ts", phase("bughunt")).kind).toBe("none");
});

test("paths outside the project and .git are refused, links cannot lead out", () => {
  const d = proj();
  const outside = proj();
  fs.symlinkSync(outside, path.join(d, "link"));
  expect(g("Write", "/etc/passwd", phase("code"), { dir: d }).kind).toBe("deny");
  expect(g("Write", "../x", phase("code"), { dir: d }).kind).toBe("deny");
  expect(g("Write", path.join(d, ".git", "hooks", "x"), phase("code"), { dir: d }).kind).toBe("deny");
  if (process.platform !== "win32") expect(targetOf(d, { file_path: path.join(d, "link", "f.ts") })).toEqual({ outside: true });
  expect(g("Write", "src/new/deep/a.ts", phase("code"), { dir: d }).kind).toBe("none"); // a folder that does not exist yet is fine
});

test("strict test-first: only strict, only with a runner, only source in code and fix, until a failing run", () => {
  const strict = { profile: "strict", runner: true };
  const r = g("Edit", "/proj/src/a.ts", phase("code"), strict);
  expect(r).toMatchObject({ kind: "deny", release: "test_first" });
  expect(g("Write", "/proj/tests/a.test.ts", phase("code"), strict).kind).toBe("none"); // writing the test is the point
  expect(g("Edit", "/proj/src/a.ts", phase("code", { red: true }), strict).kind).toBe("none");
  expect(g("Edit", "/proj/src/a.ts", phase("code"), { profile: "standard", runner: true }).kind).toBe("none");
  expect(g("Edit", "/proj/src/a.ts", phase("code"), { profile: "strict", runner: false }).kind).toBe("none");
  expect(g("Edit", "/proj/src/a.ts", phase("fix"), strict).kind).toBe("deny");
});

test("test runs are recognised across common runners", () => {
  for (const c of ["pytest -q", "python -m pytest tests", "python3.11 -m pytest", "npm test", "npm run test -- --watch=false", "bun test", "bun run test", "go test ./...", "cargo test", "cd x && jest", "dotnet test", "./gradlew test", "mvn -q test", "make test", "CI=1 pytest -q 2>&1 | tail", "npx playwright test"]) expect(looksLikeTestRun(c), c).toBe(true);
  for (const c of ["ls", "git status", "cat test.txt", "echo pytest", "which pytest", "grep -r pytest .", "pip install pytest"]) expect(looksLikeTestRun(c), c).toBe(false);
  expect(looksLikeTestRun("make check", ["make check"])).toBe(true);
});

test("the run's own files stay off limits: run.json, other phases' files, gate files", () => {
  for (const f of ["/proj/.loadout/runs/r1/run.json", "/proj/.loadout/runs/r1/p2-notes.md", "/proj/.loadout/runs/r2/p1-x.md", "/proj/.loadout/profile.json"]) expect(g("Write", f, phase("code")).kind, f).toBe("deny");
});

test("a link at the file itself cannot lead out of the project", () => {
  if (process.platform === "win32") return;
  const d = proj();
  const outside = proj();
  fs.writeFileSync(path.join(outside, "secret"), "x");
  fs.symlinkSync(path.join(outside, "secret"), path.join(d, "notes.ts"));
  fs.symlinkSync(path.join(outside, "nothing-yet"), path.join(d, "dangling.ts"));
  expect(g("Write", path.join(d, "notes.ts"), phase("code"), { dir: d }).kind).toBe("deny");
  expect(g("Write", path.join(d, "dangling.ts"), phase("code"), { dir: d }).kind).toBe("deny");
});

test("Bash writes are checked by what they visibly write; reads and unclear commands pass", () => {
  const b = (cmd: string, ph = phase("bughunt")) => phaseGuard("Bash", { command: cmd }, { projectDir: "/proj", phase: ph, runId: "r1", hasTestRunner: false });
  for (const c of ["echo x >> src/a.py", "cat > src/a.py <<EOF\nx\nEOF", "sed -i 's/a/b/' src/a.py", "printf hi | tee src/a.py", "touch src/new.py", "rm src/a.py", "cp a.py src/a.py"]) expect(b(c).kind, c).toBe("deny");
  for (const c of ["ls -la", "cat src/a.py", "pytest -q 2>&1 | tail -5", "echo hi > /dev/null", "grep x a.py 2>&1", "git status"]) expect(b(c).kind, c).toBe("none");
  expect(b("cat > tests/test_a.py <<EOF\nx\nEOF", phase("code")).kind).toBe("none");
  expect(b("cat > src/a.py <<EOF\nx\nEOF", phase("tests")).kind).toBe("deny");
  expect(phaseGuard("Bash", { command: "echo x > src/a.py" }, { projectDir: "/proj", phase: phase("code"), runId: "r1", profile: "strict", hasTestRunner: true })).toMatchObject({ kind: "deny", release: "test_first" });
});

test("heredoc bodies are data, not write targets (bench: cat > textstats.py <<'EOF' was denied)", () => {
  expect(bashTargets("cd /x/project; cat > textstats.py <<'EOF'\nimport re\nx = a > b\nEOF")).toEqual(["textstats.py"]);
  expect(bashTargets("cat > .loadout/runs/r1/tests.md <<'EOF'\n# Tests\nrun src/a.py > out\nEOF")).toEqual([".loadout/runs/r1/tests.md"]);
  for (const h of ["<<EOF", "<<-EOF", '<<"EOF"', "<< 'EOF'"]) expect(bashTargets(`cat > a.py ${h}\nrm /etc/x > /tmp/y\n\tEOF\nEOF\ntouch b.py`), h).toEqual(["a.py", "b.py"]);
  expect(bashTargets("echo hi > a.txt")).toEqual(["a.txt"]);
  expect(bashTargets("cat <<< 'x > y' > a.txt")).toContain("a.txt"); // a here-string is not a heredoc
  // Relative targets resolve against the project (the guard does not follow `cd`), so `cd <project>; cat > f <<EOF` is inside.
  const b = (cmd: string) => phaseGuard("Bash", { command: cmd }, { projectDir: "/proj", phase: phase("code"), runId: "r1", hasTestRunner: false });
  expect(b("cd /proj; cat > textstats.py <<'EOF'\nimport sys\nprint(1, file=open('/tmp/x', 'w'))\necho > /etc/passwd\nEOF").kind).toBe("none");
  expect(b("cat > /etc/x.py <<'EOF'\nx\nEOF").kind).toBe("deny");
});

test("review fixes: a heredoc fed to a shell is commands; quoted or arithmetic << starts no heredoc", () => {
  expect(bashTargets("bash <<'EOF'\nrm src/a.py\nEOF")).toEqual(["src/a.py"]);
  expect(bashTargets("sh -s <<EOF\ntouch src/c.py\nEOF")).toEqual(["src/c.py"]);
  expect(bashTargets("/bin/zsh <<-EOF\nmkdir src/d\nEOF")).toEqual(["src/d"]);
  expect(bashTargets("cat <<EOF | sh\necho x > src/a.py\nEOF")).toEqual(["src/a.py"]);
  expect(bashTargets("cat <<'EOF' | sudo bash -s\nrm src/e.py\nEOF")).toEqual(["src/e.py"]);
  expect(bashTargets('echo "<<X"\necho x > src/a.py')).toEqual(["src/a.py"]);
  expect(bashTargets("echo '<<X'\ntouch src/f.py")).toEqual(["src/f.py"]);
  expect(bashTargets("echo $((1<<n))\ntouch src/b.py")).toEqual(["src/b.py"]);
  expect(bashTargets("cat > a.py <<\"EOF\"\nrm /x\nEOF")).toEqual(["a.py"]); // the quoted delimiter forms still work
  expect(bashTargets("ssh host <<EOF\nrm /x\nEOF")).toEqual(["/x"]); // round 4: not allowlisted, so the body is checked (over-report)
});

test("review round 2: no space before << still feeds the shell; comments, escapes and let start no heredoc", () => {
  expect(bashTargets("bash<<EOF\nrm src/a.py\nEOF")).toEqual(["src/a.py"]);
  expect(bashTargets("sh<<'EOF'\ntouch src/b.py\nEOF")).toEqual(["src/b.py"]);
  expect(bashTargets("zsh<<-EOF\nmkdir src/c\nEOF")).toEqual(["src/c"]);
  expect(bashTargets("ash <<EOF\nrm src/d.py\nEOF")).toEqual(["src/d.py"]);
  expect(bashTargets("mksh<<EOF\nrm src/e.py\nEOF")).toEqual(["src/e.py"]);
  expect(bashTargets("echo hi # <<X\ntouch src/f.py")).toEqual(["src/f.py"]);
  expect(bashTargets("echo \\<<X\ntouch src/g.py")).toEqual(["src/g.py"]);
  expect(bashTargets("let x=1<<n\ntouch src/h.py")).toEqual(["src/h.py"]);
  expect(bashTargets('cat > a.py <<"EOF" # note\nrm /x\nEOF')).toEqual(["a.py", "/x"]); // round 4: a trailing comment is off the allowlist, body checked
});

test("review round 3: a backslash ending a single-quoted string does not unquote a later <<", () => {
  expect(bashTargets("echo 'a\\' '<<X'\ntouch src/a.py")).toEqual(["src/a.py"]);
  expect(bashTargets("tr '\\' '/' '<<X'\ntouch src/a.py")).toEqual(["src/a.py"]);
  expect(bashTargets("git commit -m \"$(cat <<'EOF'\nfix: x > y\nEOF\n)\"\ntouch src/b.py")).toEqual(["src/b.py"]);
  expect(bashTargets("cat <<EOF # comment\nrm /x\nEOF")).toEqual(["/x"]); // round 4: off the allowlist, body checked
});

test("review round 4: only allowlisted data heredocs drop their body; any other << keeps it checked", () => {
  // Allowlisted: the body is file data or a commit message.
  expect(bashTargets("cat <<'EOF' > a.py\nrm /x\nEOF\ntouch b.py")).toEqual(["a.py", "b.py"]);
  expect(bashTargets("cat >> a.py <<EOF\nrm /x\nEOF")).toEqual(["a.py"]);
  expect(bashTargets("tee -a a.py <<'EOF' > /dev/null\nrm /x\nEOF")).toEqual(["a.py"]);
  expect(bashTargets("cd /x/p && tee a.py <<EOF\nrm /x\nEOF")).toEqual(["a.py"]);
  expect(bashTargets("git commit -m \"$(cat <<'EOF'\nrm src/q.py\nEOF\n)\"\ntouch src/a.py")).toEqual(["src/a.py"]);
  expect(bashTargets("gh pr create --title \"t\" --body \"$(cat <<'EOF'\nrm src/q.py\nEOF\n)\"")).toEqual([]);
  // Not allowlisted: the body is scanned.
  for (const c of [
    "bash<<EOF\nrm src/a.py\nEOF",
    "cat <<EOF | sh\ntouch src/a.py\nEOF",
    'echo "<<X"\ntouch src/a.py',
    "echo $((1<<n))\ntouch src/a.py",
    "echo 'a\\' '<<X'\ntouch src/a.py",
    "echo $'a\\'b <<X'\ntouch src/a.py",
    "printf $'\\'' '<<X'\ntouch src/a.py",
    "cat > a.b <<EOF; touch src/a.py\nEOF",
    "cat > \"a b\" <<EOF\ntouch src/a.py\nEOF",
    "git x ' -m \"$(cat <<'EOF'\n'\ntouch src/a.py\nEOF",
  ]) expect(bashTargets(c), c).toContain("src/a.py");
  // An allowlisted-looking line after quoting, comments, brackets or another heredoc may be inside a string: keep checking.
  for (const c of [
    "echo '\"'\"\ncat > f <<EOF\n\"\ntouch src/a.py\nEOF",
    "tr a b <<X\n'\nX\necho '\ncat > f <<EOF\n'\ntouch src/a.py\nEOF",
    "x=\"$(echo \"\ncat > f <<EOF\n\")\"\ntouch src/a.py\nEOF",
    "echo ${x:-\ncat > f <<EOF\n}\ntouch src/a.py\nEOF",
  ]) expect(bashTargets(c), c).toContain("src/a.py");
  // An unquoted delimiter expands $(…) and `…` in the body, and a trailing \ can join lines into the delimiter.
  expect(bashTargets("cat > a.py <<EOF\n$(true; touch src/a.py )\nEOF")).toContain("src/a.py");
  expect(bashTargets("cat > a.py <<EOF\nE\\\nOF\ntouch src/a.py\nEOF")).toContain("src/a.py");
  expect(bashTargets("cat > a.py <<'EOF'\n$(touch src/q.py)\nEOF")).toEqual(["a.py"]);
  // A $( or ` that spans lines runs the lines after it too: dropping stops there.
  expect(bashTargets("cat > a.py <<EOF\n$(true\ntouch src/a.py\n)\nEOF")).toContain("src/a.py");
  expect(bashTargets("cat > a.py <<EOF\n`true\nrm src/b.py\n`\nEOF")).toContain("src/b.py");
});

test("=> and >= in code are not redirects; a fix phase may write docs", () => {
  expect(bashTargets('bun -e "[1].map(x => console.log(x))"')).toEqual([]);
  expect(bashTargets('bun -e "console.log(1>=0)"')).toEqual([]);
  expect(bashTargets("echo hi 2> err.txt")).toEqual(["err.txt"]);
  expect(allowedAreas("fix")).toContain("docs");
});

test("DOGFOOD #20/#35: quoted script text is not a write target; Claude's scratchpad is writable", () => {
  expect(bashTargets(`bun -e "const a = 1; touch b"`)).toEqual([]);
  expect(bashTargets(`bun -e 'if (a > b) console.log(x)'`)).toEqual([]);
  expect(bashTargets(`python3 -c "print(1)" > out.txt`)).toEqual(["out.txt"]);
  expect(bashTargets(`rm "my file.txt"`)).toEqual(["my file.txt"]);
  expect(bashTargets(`echo "a; b" && touch c`)).toEqual(["c"]);
  const pad = path.join(os.tmpdir(), "claude-1000", "proj", "sess", "scratchpad", "probe.ts");
  expect(g("Write", pad, phase("bughunt")).kind).toBe("none");
  expect(g("Write", pad, phase("fix")).kind).toBe("none");
  expect(g("Write", path.join(os.tmpdir(), "elsewhere", "x"), phase("fix")).kind).toBe("deny");
  expect(g("Write", path.join(os.tmpdir(), "claude-1000", "..", "x"), phase("fix")).kind).toBe("deny");
});

test("DOGFOOD #74: a phase writes in the run's scratch folder, by full path or after cd, and nowhere else outside", () => {
  const scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "loadout-r1-")));
  dirs.push(scratch);
  const d = proj();
  const b = (cmd: string, o: { scratch?: string } = { scratch }) => phaseGuard("Bash", { command: cmd }, { projectDir: d, phase: phase("bughunt"), runId: "r1", hasTestRunner: false, ...o }).kind;
  expect(b(`cat > ${scratch}/p.mjs <<'EOF'\nx\nEOF`)).toBe("none");
  expect(b(`cd ${scratch} && cat > probe.mjs <<'EOF'\nx\nEOF`)).toBe("none");
  expect(b(`cd "${scratch}" && printf x > sample.txt && rm sample.txt`)).toBe("none");
  expect(phaseGuard("Write", { file_path: path.join(scratch, "a.py") }, { projectDir: d, phase: phase("bughunt"), runId: "r1", hasTestRunner: false, scratch }).kind).toBe("none");
  expect(b(`cd ${scratch} && echo x > ../elsewhere.txt`)).toBe("deny");
  expect(b(`cd ${scratch} && cd ${d} && echo x > src.py`)).toBe("deny"); // a second cd: relative targets are the project's again
  expect(b(`cd ${scratch}; echo x > src.py`)).toBe("deny"); // without && a failed cd would write in the project
  expect(b(`echo x > ${path.join(os.tmpdir(), "other.txt")}`)).toBe("deny");
  expect(b(`echo x > ${scratch}/p.txt`, {})).toBe("deny");
  expect(b(`echo x > ${os.tmpdir()}/p.txt`, { scratch: os.tmpdir() })).toBe("deny"); // only a loadout-<run>-* folder counts (run.json is a file in the project)
  fs.symlinkSync(d, path.join(scratch, "link"), "junction");
  expect(b(`echo x > ${scratch}/link/src.py`)).toBe("deny"); // the real target is the project: its area rules apply
});

test("A1: a symlink in the claude scratchpad cannot carry a write out of it", () => {
  if (process.platform === "win32") return;
  const tmp = fs.realpathSync.native(os.tmpdir());
  const sp = fs.mkdtempSync(path.join(tmp, "claude-a1-"));
  const outside = proj();
  dirs.push(sp);
  fs.mkdirSync(path.join(sp, "s"));
  fs.symlinkSync(outside, path.join(sp, "s", "link"));
  const d = proj();
  expect(g("Write", path.join(sp, "s", "plain.txt"), phase("code"), { dir: d }).kind).toBe("none");
  expect(g("Write", path.join(sp, "s", "link", "x.txt"), phase("code"), { dir: d }).kind).toBe("deny");
});

test("A8: phase p1 cannot write phase p1-x's handoff", () => {
  const d = proj();
  const ph = phase("code", { handoff: { path: ".loadout/runs/r1/p1-code.md", required_sections: [] } as never });
  expect(g("Write", `${d}/.loadout/runs/r1/p1-code.md`, ph, { dir: d }).kind).toBe("none");
  expect(g("Write", `${d}/.loadout/runs/r1/p1-brief.md`, ph, { dir: d }).kind).toBe("none");
  expect(g("Write", `${d}/.loadout/runs/r1/p1-x-code.md`, ph, { dir: d }).kind).toBe("deny");
  expect(g("Write", `${d}/.loadout/runs/r1/p1-x-brief.md`, ph, { dir: d }).kind).toBe("deny");
});

test("bashTargets: cp/install/ln write only the destination; mv also its sources", () => {
  expect(bashTargets("cp /usr/share/dict/words fixtures/")).toEqual(["fixtures/"]);
  expect(bashTargets("ln -s ../shared/x .")).toEqual(["."]);
  expect(bashTargets("cp tests/x.ts src/")).toEqual(["src/"]);
  expect(bashTargets("cp -t dest a b")).toEqual(["dest"]);
  expect(bashTargets("install --target-directory=dest a b")).toEqual(["dest"]);
  expect(bashTargets("mv a.ts src/b.ts")).toEqual(["a.ts", "src/b.ts"]);
});

test("bashTargets: sed/perl -i skips every script, keeps every file", () => {
  expect(bashTargets("sed -i '' 's/a/b/' f")).toEqual(["f"]);
  expect(bashTargets("sed -i -e 's/a/b/' -e 's/c/d$/' f")).toEqual(["f"]);
  expect(bashTargets("sed -i.bak 's/a/b/' f g")).toEqual(["f", "g"]);
  expect(bashTargets("perl -pi -e 's/a/$1/' f")).toEqual(["f"]);
  expect(bashTargets("sed -i 's/a/b/' src/a.py $X/b")).toEqual(["src/a.py", "$X/b"]);
});

test("cloud review: pipes and redirections are not cp/sed/mv targets", () => {
  expect(bashTargets("cp evil .loadout/runs/r1/run.json 2>/dev/null")).toEqual([".loadout/runs/r1/run.json"]);
  expect(bashTargets("cp x .git/hooks/pre-commit | cat")).toEqual([".git/hooks/pre-commit"]);
  expect(bashTargets("sed -i 's/a/b/' f | head")).toEqual(["f"]);
  expect(bashTargets("cp a b > /dev/null")).toEqual(["b"]);
  expect(bashTargets("cp a b 2>&1 | tee")).toEqual(["b"]);
  expect(bashTargets("cp a b &> /dev/null")).toEqual(["b"]);
  expect(bashTargets("cp a b >> log.txt")).toEqual(expect.arrayContaining(["b", "log.txt"]));
  expect(bashTargets("cp a b 2> err.txt")).toEqual(expect.arrayContaining(["b", "err.txt"]));
  expect(bashTargets("cp a b < in.txt")).toEqual(["b"]);
  expect(bashTargets("cat x | cp a .git/hooks/h")).toEqual([".git/hooks/h"]);
  expect(bashTargets("mv a b 2>/dev/null")).toEqual(["a", "b"]);
  expect(bashTargets("cp a '$D' | cat")).toEqual(["$D"]);
  const b = (cmd: string) => phaseGuard("Bash", { command: cmd }, { projectDir: "/proj", phase: phase("code"), runId: "r1", hasTestRunner: false });
  for (const c of ["cp evil .loadout/runs/r1/run.json 2>/dev/null", "cp x .git/hooks/pre-commit | cat", "cp a b > /dev/null; cp x .git/hooks/p 2>&1"]) expect(b(c).kind, c).toBe("deny");
  expect(b("cp a src/b.py 2>/dev/null | cat").kind).toBe("none");
});
