import { describe, expect, test } from "bun:test";
import { judge } from "../../spikes/s12";

type Rec = Record<string, unknown>;
const intended: Record<string, string[]> = {
  "exec-space": ["a b", `q"`], "exec-meta": ["x"], "shell-quoted": ["y"], "fallback-path": ["z"],
  "exec-cmd": ["c"], "shell-unquoted": ["u"], "shell-cmd": ["sc"], "ps-quoted": ["p"],
};
const rec = (tag: string, argv = intended[tag]): Rec => ({ tag, argv, msystem: null, shell: "/bin/sh" });
const all = (...tags: string[]) => tags.map((t) => rec(t));

describe("s12 judge", () => {
  test("go with exact argv; controls recorded", () => {
    const o = judge({ platform: "linux", intended, hookCalls: all("exec-space", "exec-meta", "shell-quoted") });
    expect(o.verdict).toBe("go");
    expect((o.numbers.variants as Rec)["exec-space"]).toMatchObject({ ran: true, argvExact: true });
    expect((o.numbers.controls as Rec)["shell-unquoted"]).toMatchObject({ ran: false });
  });
  test("exec-space missing, fallback ran: no-go, fallback go", () => {
    const o = judge({ platform: "linux", intended, hookCalls: all("exec-meta", "shell-quoted", "fallback-path") });
    expect(o.verdict).toBe("no-go");
    expect(o.numbers.fallback).toBe("go");
    expect(o.notes.join()).toContain("exec-space");
  });
  test("fallback also failed: not proven", () => {
    const o = judge({ platform: "linux", intended, hookCalls: all("exec-meta", "shell-quoted") });
    expect(o.notes.join()).toContain("fallback not proven (D-10)");
    expect(o.numbers.fallback).toBe("not proven");
  });
  test("failing controls do not change verdict", () => {
    const o = judge({ platform: "win32", intended, hookCalls: all("exec-space", "exec-meta", "shell-quoted") });
    expect(o.verdict).toBe("go");
    expect((o.numbers.controls as Rec)["exec-cmd"]).toMatchObject({ ran: false });
  });
  test("win32-only arms are n/a on posix", () => {
    const o = judge({ platform: "darwin", intended, hookCalls: all("exec-space", "exec-meta", "shell-quoted") });
    expect((o.numbers.variants as Rec)["ps-quoted"]).toBe("n/a (platform)");
  });
  test("argv mismatch counts as not run", () => {
    const hookCalls = [rec("exec-space", ["a b", "q"]), ...all("exec-meta", "shell-quoted")];
    const o = judge({ platform: "linux", intended, hookCalls });
    expect(o.verdict).toBe("no-go");
    expect((o.numbers.variants as Rec)["exec-space"]).toMatchObject({ ran: true, argvExact: false });
  });
});
