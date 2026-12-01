import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { judge, peSubsystem, prompt } from "../../spikes/s11";

type Rec = Record<string, unknown>;
const nonce = "ping-test1234";
const events = (): Rec[] =>
  readFileSync(join(import.meta.dir, "fixtures", "stream-s11.jsonl"), "utf8").trimEnd().split("\n").map((l) => JSON.parse(l));
const input = () => ({
  events: events(),
  mcpCalls: [
    { kind: "mcp", method: "initialize", id: 0, durationMs: 2, uptimeMs: 80 },
    { kind: "mcp", method: "tools/call", id: 1, params: { name: "echo", arguments: { text: nonce } }, durationMs: 1, uptimeMs: 900 },
  ] as Rec[],
  hookCalls: [
    { kind: "hook", event: "SessionStart", stdin: "{}", durationMs: 1, uptimeMs: 50 },
    { kind: "hook", event: "UserPromptSubmit", stdin: `{"prompt":"... ${nonce} ..."}`, durationMs: 1, uptimeMs: 48 },
  ] as Rec[],
  nonce,
  mcpList: "probe: /x/probe mcp --dir /f - ✓ Connected",
  platform: "linux" as NodeJS.Platform,
});

describe("s11 judge", () => {
  test("go", () => {
    const o = judge(input());
    expect(o.verdict).toBe("go");
    expect(o.notes).toEqual([]);
    expect(o.numbers).toMatchObject({
      costUsd: 0.0123, durationMs: 4200, mcpInitUptimeMs: 80, echoDurationMs: 1,
      hookUptimeMs: { SessionStart: 50, UserPromptSubmit: 48 },
    });
  });
  test("missing SessionStart", () => {
    const i = input();
    i.hookCalls = i.hookCalls.filter((h) => h.event !== "SessionStart");
    const o = judge(i);
    expect(o.verdict).toBe("no-go");
    expect(o.notes.join()).toContain("SessionStart");
  });
  test("init failed", () => {
    const i = input();
    (i.events[0]!.mcp_servers as Rec[])[0]!.status = "failed";
    const o = judge(i);
    expect(o.verdict).toBe("no-go");
    expect(o.notes.join()).toContain("init");
  });
  test("mcp list not connected", () => {
    const o = judge({ ...input(), mcpList: "probe: x - ✗ Failed" });
    expect(o.verdict).toBe("no-go");
    expect(o.notes.join()).toContain("mcp list");
  });
  test("denied", () => {
    const i = input();
    i.mcpCalls = i.mcpCalls.filter((m) => m.method !== "tools/call");
    (i.events[4] as Rec).permission_denials = [{ tool_name: "mcp__probe__echo" }];
    const o = judge(i);
    expect(o.verdict).toBe("no-go");
    expect(o.notes.join()).toContain("denied");
  });
  test("did not call", () => {
    const i = input();
    i.mcpCalls = i.mcpCalls.filter((m) => m.method !== "tools/call");
    const o = judge(i);
    expect(o.verdict).toBe("no-go");
    expect(o.notes.join()).toContain("did not call");
  });
  test("no tool_result", () => {
    const i = input();
    i.events = i.events.filter((e) => e.type !== "user");
    const o = judge(i);
    expect(o.verdict).toBe("no-go");
    expect(o.notes.join()).toContain("tool_result");
  });
  test("prompt", () => {
    expect(prompt("ping-x")).toContain("mcp__probe__echo");
    expect(prompt("ping-x")).toContain("ping-x");
  });
});

describe("s11 console evidence (win32, D-09)", () => {
  const win = (c: unknown) => {
    const i = input();
    const hookCalls = i.hookCalls.map((h) => (c === undefined ? h : { ...h, console: c }));
    const mcpCalls = i.mcpCalls.map((m) => (c === undefined ? m : { ...m, console: c }));
    return judge({ ...i, hookCalls, mcpCalls, platform: "win32" });
  };
  test("hidden console keeps go", () => {
    expect(win({ hwnd: 0, visible: false }).verdict).toBe("go");
  });
  test("visible window is no-go", () => {
    const o = win({ hwnd: 123, visible: true });
    expect(o.verdict).toBe("no-go");
    expect(o.notes.join()).toContain("console window visible");
  });
  test("ffi-unavailable never passes", () => {
    const o = win("ffi-unavailable");
    expect(o.verdict).toBe("no-go");
    expect(o.notes.join()).toContain("inconclusive");
  });
  test("missing console evidence", () => {
    const o = win(undefined);
    expect(o.verdict).toBe("no-go");
    expect(o.notes.join()).toContain("no console evidence");
  });
  test("WR-06: malformed console records never pass", () => {
    for (const c of [{}, { hwnd: 0 }, { error: "boom" }, { visible: "no" }, { visible: null }, "weird", 0, null]) {
      const o = win(c);
      expect(o.verdict).toBe("no-go");
      expect(o.notes.join()).toContain("malformed");
    }
  });
  test("linux ignores console", () => {
    expect(judge(input()).verdict).toBe("go");
  });
});

describe("peSubsystem", () => {
  const pe = (sub: number) => {
    const b = new Uint8Array(0x200);
    const v = new DataView(b.buffer);
    v.setUint32(0x3c, 0x80, true);
    v.setUint32(0x80, 0x00004550, true);
    v.setUint16(0x80 + 24 + 68, sub, true);
    return b;
  };
  test("reads 3 and 2", () => {
    expect(peSubsystem(pe(3))).toBe(3);
    expect(peSubsystem(pe(2))).toBe(2);
  });
  test("rejects non-PE", () => {
    expect(() => peSubsystem(new Uint8Array(0x200))).toThrow("not a PE file");
  });
});
