import { expect, test } from "bun:test";
import { guardDecision, isReadOnlyBash } from "../../../src/core/guard";

const S = { needs_scout: false, guard_fired: false };
const NS = { needs_scout: true, guard_fired: false, request: { id: "rq_ABC", scout_running: false } };
const SCOUT = "mcp__loadout__loadout_scout_context";

test("rule 2 scout-only tools", () => {
  for (const t of [SCOUT, "mcp__loadout__loadout_plan_submit"]) {
    for (const a of ["", "general-purpose", undefined]) {
      expect(guardDecision({ tool_name: t, tool_input: {}, agent_type: a }, S)).toEqual({ kind: "deny", reason: "scout-only tool" });
    }
    expect(guardDecision({ tool_name: t, tool_input: {}, agent_type: "loadout-scout" }, S)).toEqual({ kind: "none" });
  }
});

test("rule 4 deny, then wait variant", () => {
  const i = { tool_name: "Write", tool_input: {}, agent_type: "" };
  expect(guardDecision(i, NS)).toEqual({ kind: "deny", reason: "Run loadout-scout first (request rq_ABC). If the user asked you not to run agents, retry this edit; loadout will allow it." });
  const running = { ...NS, request: { id: "rq_ABC", scout_running: true } };
  expect(guardDecision(i, running)).toEqual({ kind: "deny", reason: "Wait for loadout-scout (request rq_ABC) to finish, then retry this edit." });
});

test("rule 5", () => {
  const i = { tool_name: "Edit", tool_input: {} };
  expect(guardDecision(i, { ...NS, guard_fired: true })).toEqual({ kind: "allow_fallback" });
  expect(guardDecision(i, { ...NS, guard_fired: true, request: { id: "rq_ABC", scout_running: true } })).toEqual({ kind: "allow" });
});

test("bash read-only vs mutating", () => {
  const d = (command: unknown) => guardDecision({ tool_name: "Bash", tool_input: { command } }, NS).kind;
  expect(d("git status | grep x")).toBe("none");
  expect(d("ls -la")).toBe("none");
  expect(d("rm -rf x")).toBe("deny");
  expect(d("git push")).toBe("deny");
  expect(d("git status; rm x")).toBe("deny");
  expect(d("ls && rm x")).toBe("deny");
  expect(d("ls || rm x")).toBe("deny");
  expect(d("cat a > b")).toBe("deny");
  expect(d("echo $(rm x)")).toBe("deny");
  expect(d("ls | rm x")).toBe("deny");
  expect(d("ls\nrm x")).toBe("deny");
  expect(d("lsof")).toBe("deny");
  expect(isReadOnlyBash("wc -l f")).toBe(true);
});

test("non-main agents and non-mutating tools pass", () => {
  expect(guardDecision({ tool_name: "Write", tool_input: {}, agent_type: "lo-x" }, NS)).toEqual({ kind: "none" });
  expect(guardDecision({ tool_name: "Read", tool_input: {} }, NS)).toEqual({ kind: "none" });
  expect(guardDecision({ tool_name: "Write", tool_input: {} }, S)).toEqual({ kind: "none" });
});

test("tool_input string and object agree", () => {
  for (const command of ["git log | head", "rm -rf x"]) {
    const o = { command };
    expect(guardDecision({ tool_name: "Bash", tool_input: JSON.stringify(o) }, NS)).toEqual(guardDecision({ tool_name: "Bash", tool_input: o }, NS));
  }
});

test("bash mutating flags and expansions are not read-only", () => {
  for (const c of ["find . -delete", "find . -exec rm {} +", "find . -fprint x", "rg --pre sh x", "git branch -D x", "git branch newname",
    "git diff --output=x", "git show --output x", "tree -o x", "ls ${X:=1}", "ls $HOME", "git status | find . -ok rm"]) {
    expect(isReadOnlyBash(c)).toBe(false);
  }
  for (const c of ["git status", "git log --oneline -5", "git branch -a", "git branch --show-current", "find . -name '*.ts'", "rg foo src", "tree src", "git status | grep x"]) {
    expect(isReadOnlyBash(c)).toBe(true);
  }
});

test("a leading cd into a plain path does not make a read-only command mutating (dogfood)", () => {
  for (const c of ["cd /data/x; grep -rn foo src | head -5", 'cd "/a b" && git status', "cd src && ls"]) expect(isReadOnlyBash(c)).toBe(true);
  for (const c of ["cd $(rm x); ls", "cd /x; rm y", "cd /x && ls > f", "cd /x; cd /y; rm z", "cd /x || ls", "cd `rm x` && ls", "cd /x;"]) expect(isReadOnlyBash(c)).toBe(false);
});

test("missing request id reason", () => {
  expect(guardDecision({ tool_name: "Write", tool_input: {} }, { needs_scout: true, guard_fired: false }))
    .toEqual({ kind: "deny", reason: "Run loadout-scout first (request unknown). If the user asked you not to run agents, retry this edit; loadout will allow it." });
});

test("shell quoting/escaping cannot hide flags", () => {
  for (const c of ['find . "-delete"', 'find . -de""lete', "find . \\-delete", 'rg "--pre" sh x', 'git diff "--output=x"', 'tree "-o" x', "rg --hostname-bin sh x"]) {
    expect(isReadOnlyBash(c)).toBe(false);
  }
  expect(isReadOnlyBash("find . -name '*.ts'")).toBe(true);
});

test("loadout_phase_result: installed lo-phase-<kind> agents only", () => {
  const R = "mcp__loadout__loadout_phase_result";
  const g = (agent_type?: string) => guardDecision({ tool_name: R, tool_input: { run_id: "rabcde" }, agent_type }, S).kind;
  expect(g("lo-phase-code")).toBe("none");
  expect(g("lo-phase-tests")).toBe("none");
  for (const a of ["general-purpose", undefined, "", "loadout-scout", "lo-other", "lo-rabcde-p1-code", "lo-phase-", "lo-phase-Code"]) expect(g(a)).toBe("deny");
});

test("read-only loadout CLI calls pass, others do not", () => {
  for (const c of ["loadout registry list", "loadout registry list --type skill | head", "loadout plugins list", "loadout ai status", "loadout doctor", "loadout doctor --json", "loadout cards list"]) expect(isReadOnlyBash(c)).toBe(true);
  for (const c of ["loadout registry build", "loadout plugins migrate x@y --yes", "loadout off", "loadout config set a b", "loadout"]) expect(isReadOnlyBash(c)).toBe(false);
});

test("loadout stats with plain flags passes", () => {
  for (const c of ["loadout stats", "loadout stats --json", "loadout stats --days 7"]) expect(isReadOnlyBash(c)).toBe(true);
  expect(isReadOnlyBash("loadout stats --out x")).toBe(false);
});

test("chains of read-only commands joined by && or ; pass; one mutating part denies (dogfood #15)", () => {
  for (const c of ["cd /work/loadout && ls src && grep -n x src/a.ts | head -5 && wc -l src/a.ts", "ls src && wc -l a", "ls; git status", "cd /a && cd b; ls"]) expect(isReadOnlyBash(c)).toBe(true);
  for (const c of ["ls && wc -l a && rm b", "ls; rm b", "ls && ", "ls & rm b", "ls &&& rm b", "cd /a && ls > f"]) expect(isReadOnlyBash(c)).toBe(false);
});

test("doctor is read-only only without flags that write", () => {
  expect(isReadOnlyBash("loadout doctor --json")).toBe(true);
  for (const c of ["loadout doctor --json --fix", "loadout doctor --fix"]) expect(isReadOnlyBash(c)).toBe(false);
});
