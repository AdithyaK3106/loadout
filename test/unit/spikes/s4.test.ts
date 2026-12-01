import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { fallbackVerdicts, fingerprint, isMachinePrompt, judge, loadFixture, replay, s4, VARIANTS } from "../../spikes/s4";

type Rec = Record<string, unknown>;
const rec = (ts: string, event: string, stdin: Rec = {}): Rec => ({ ts, event, stdin: JSON.stringify(stdin) });
const typed = (sid = "s1") => rec("2026-01-01T00:00:00.000Z", "UserPromptSubmit", { session_id: sid, prompt: "hi" });
const machine = (prompt: string, extra: Rec = {}, sid = "s1") => rec("2026-01-01T00:00:10.000Z", "UserPromptSubmit", { session_id: sid, prompt, ...extra });
const ok = { hookCalls: [typed(), machine("<task-notification>x</task-notification>")] };
const all = { reportBack: ok, loop: ok, scheduled: ok, crossSession: ok };

describe("fingerprint", () => {
  test("extra keys", () => expect(fingerprint({ prompt: "a" }, { prompt: "b", origin: "x" })).toMatchObject({ status: "fingerprint", extraKeys: ["origin"] }));
  test("tag", () => expect(fingerprint({ prompt: "a" }, { prompt: " <loop-tick>b" })).toMatchObject({ status: "fingerprint", tag: "loop-tick" }));
  test("none", () => expect(fingerprint({ prompt: "a" }, { prompt: "plain" }).status).toBe("no-fingerprint"));
});

describe("s4 judge", () => {
  test("all fingerprinted is go", () => {
    const o = judge({ variants: all });
    expect(o.verdict).toBe("go");
    expect((o.numbers.variantDetail as Rec).reportBack).toMatchObject({ status: "fingerprint", tag: "task-notification" });
  });
  test("single record is unreachable", () => {
    const o = judge({ variants: { ...all, loop: { hookCalls: [typed()] } } });
    expect(o.verdict).toBe("no-go");
    expect((o.numbers.variants as Rec).loop).toBe("no-go");
    expect((o.numbers.variantDetail as Rec).loop).toEqual({ status: "unreachable-in-p" });
    expect(o.notes).toContain("loop: unreachable in -p (try tmux, D-05)");
  });
  test("no fingerprint is no-go", () => {
    const o = judge({ variants: { ...all, scheduled: { hookCalls: [typed(), machine("plain")] } } });
    expect(o.verdict).toBe("no-go");
  });
  test("crossSession filters by receiver session", () => {
    const calls = [typed("r"), machine("<x>m", {}, "other"), machine("<cross-session>m", {}, "r")];
    const o = judge({ variants: { ...all, crossSession: { hookCalls: calls, sessionId: "r" } } });
    expect((o.numbers.variantDetail as any).crossSession.tag).toBe("cross-session");
    const only = judge({ variants: { ...all, crossSession: { hookCalls: [typed("r"), machine("<x>m", {}, "other")], sessionId: "r" } } });
    expect((only.numbers.variants as Rec).crossSession).toBe("no-go");
  });
  test("report-back gap", () => {
    const hc = [typed(), rec("2026-01-01T00:00:05.000Z", "SubagentStop"), rec("2026-01-01T00:00:07.000Z", "SubagentStop"), machine("<task-notification>x")];
    expect(judge({ variants: { ...all, reportBack: { hookCalls: hc } } }).numbers.reportBackGapMs).toBe(3000);
    expect(judge({ variants: all }).numbers.reportBackGapMs).toBeUndefined();
  });
  test("win32 skip is a note", () => {
    const o = judge({ variants: { ...all, crossSession: "not run on win32" } });
    expect(o.verdict).toBe("go");
    expect(Object.keys(o.numbers.variants as Rec)).not.toContain("crossSession");
    expect(o.notes.join()).toContain("crossSession: n/a on win32 (no tmux); -p arm only");
  });
});

const T = Date.parse("2026-01-01T00:00:10.000Z");
describe("isMachinePrompt", () => {
  test("wrapper tags", () => {
    expect(isMachinePrompt("<task-notification>\nx", T, { cronPrompts: [] })).toBe("wrapper");
    expect(isMachinePrompt("  <cross-session-message from=a>x", T, { cronPrompts: [] })).toBe("wrapper");
    expect(isMachinePrompt("<task-notificationx>", T, { cronPrompts: [] })).toBeNull();
  });
  test("cron is exact match", () => {
    const s = { cronPrompts: ["Reply with exactly: tick-x"] };
    expect(isMachinePrompt("Reply with exactly: tick-x", T, s)).toBe("cron");
    expect(isMachinePrompt("Reply with exactly: tick", T, s)).toBeNull();
    expect(isMachinePrompt("Reply with exactly: tick-x!", T, s)).toBeNull();
  });
  test("timing window", () => {
    expect(isMachinePrompt("plain", T, { lastSubagentStopMs: T - 3000, cronPrompts: [] })).toBe("timing");
    expect(isMachinePrompt("plain", T, { lastSubagentStopMs: T - 3001, cronPrompts: [] })).toBeNull();
    expect(isMachinePrompt("plain", T, { lastSubagentStopMs: T + 1, cronPrompts: [] })).toBeNull();
    expect(isMachinePrompt("plain", T, { cronPrompts: [] })).toBeNull();
  });
  test("replay only counts CronCreate seen before the prompt", () => {
    const cc = (ts: string) => rec(ts, "PostToolUse", { tool_name: "CronCreate", tool_input: { prompt: "p" } });
    const up = (ts: string) => rec(ts, "UserPromptSubmit", { prompt: "p" });
    const rows = replay([up("2026-01-01T00:00:01.000Z"), cc("2026-01-01T00:00:02.000Z"), up("2026-01-01T00:00:03.000Z")]);
    expect(rows.map((r) => r.reason)).toEqual([null, "cron"]);
  });
});

describe("s4 judge verdicts", () => {
  test("judge and summarize carry fallback verdicts", () => {
    const cc = rec("2026-01-01T00:00:05.000Z", "PostToolUse", { tool_name: "CronCreate", tool_input: { prompt: "plain" } });
    const v = { hookCalls: [typed(), cc, machine("plain")] };
    const o = judge({ variants: { ...all, loop: v, scheduled: v } });
    expect(o.numbers.verdicts).toEqual({ timingFallback: "no-go", cronPromptFallback: "go" });
    expect((s4.summarize!([o]).numbers as Rec).verdicts).toEqual({ timingFallback: "no-go", cronPromptFallback: "go" });
  });
});

const root = join(import.meta.dir, "../../..");
const fixDirs = readdirSync(join(root, "evals/fixtures/S4"), { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .flatMap((d) => readdirSync(join(root, "evals/fixtures/S4", d.name)).filter((r) => /^run\d+$/.test(r)).map((r) => `evals/fixtures/S4/${d.name}/${r}`));
const loadDir = async (dir: string) => Promise.all(VARIANTS.map(async (variant) => ({ variant, records: await loadFixture(join(root, dir), variant) })));

describe("s4 committed fixtures", () => {
  test("sessions, OSes, classification, verdicts", async () => {
    expect(fixDirs.length * 4).toBeGreaterThanOrEqual(36);
    const oses = new Set(fixDirs.map((d) => d.split("/")[3]!.split("-")[0]));
    expect([...oses].sort()).toEqual(["darwin", "linux", "win32"]);
    let timingCaught = 0;
    let machineCount = 0;
    const byOs: Record<string, { variant: (typeof VARIANTS)[number]; records: Rec[] }[]> = {};
    for (const dir of fixDirs) {
      const sessions = await loadDir(dir);
      (byOs[dir.split("/")[3]!.split("-")[0]!] ??= []).push(...sessions);
      for (const { variant, records } of sessions) {
        const rows = replay(records);
        rows.forEach((r, i) => {
          if (i < rows.length - 1) return expect(r.reason).toBeNull();
          machineCount++;
          expect(r.reason).toBe(variant === "loop" || variant === "scheduled" ? "cron" : "wrapper");
          if (variant === "loop" || variant === "scheduled") if (isMachinePrompt(r.prompt, r.at, { lastSubagentStopMs: r.state.lastSubagentStopMs, cronPrompts: [] })) timingCaught++;
        });
      }
    }
    expect(machineCount).toBeGreaterThanOrEqual(36);
    expect(timingCaught).toBe(0);
    const want = { timingFallback: "no-go", cronPromptFallback: "go" } as const;
    for (const sessions of Object.values(byOs)) expect(fallbackVerdicts(sessions)).toEqual(want);
    expect(fallbackVerdicts(Object.values(byOs).flat())).toEqual(want);
  });
});

describe("real Linux PostToolUse(CronCreate) payload", () => {
  for (const v of ["loop", "scheduled"] as const) {
    test(`${v}: hook payload carries the later prompt`, async () => {
      const raw = (await Bun.file(join(root, "evals/fixtures/S4/linux-x64-2.1.323-cronhook/run1", `${v}.hooks.jsonl`)).text()).split("\n").filter(Boolean).map((l) => JSON.parse(l) as Rec);
      expect(raw.some((r) => "derived" in r)).toBe(false);
      const last = raw.filter((r) => r.event === "UserPromptSubmit").at(-1)!;
      const prompt = JSON.parse(String(last.stdin)).prompt;
      const hit = raw.filter((r) => r.event === "PostToolUse").map((r) => ({ ts: Date.parse(String(r.ts)), p: JSON.parse(String(r.stdin)) })).filter((x) => x.p.tool_name === "CronCreate" && x.p.tool_input?.prompt === prompt);
      expect(hit.length).toBeGreaterThan(0);
      expect(hit[0]!.ts).toBeLessThan(Date.parse(String(last.ts)));
    });
  }
});

describe("S4 ledger matches fixtures", () => {
  test("numbers.verdicts equals recomputed fallbackVerdicts", async () => {
    const entries = (JSON.parse(await Bun.file(join(root, "evals/ledger.json")).text()).entries as { spike: string; fixtures: string[]; numbers: Rec }[]).filter((e) => e.spike === "S4");
    expect(entries.length).toBe(3);
    for (const e of entries) {
      const sessions = (await Promise.all(e.fixtures.map(loadDir))).flat();
      expect(e.numbers.verdicts).toEqual(fallbackVerdicts(sessions));
    }
  });
});
