import { describe, expect, test } from "bun:test";
import { judge } from "../../spikes/s14";

type Rec = Record<string, unknown>;
const side = (env: Rec, stdin: Rec, mcpEnv: Rec = { CLAUDE_CODE_ENTRYPOINT: env.CLAUDE_CODE_ENTRYPOINT }) => ({
  hookCalls: [{ event: "UserPromptSubmit", stdin: JSON.stringify(stdin), env }] as Rec[],
  mcpCalls: [{ method: "env", env: mcpEnv }] as Rec[],
});
const P = { CLAUDE_CODE_ENTRYPOINT: "sdk-cli", CLAUDE_CODE_SESSION_ATTENDED: "0", LOADOUT_HEADLESS: "1" };
const T = { CLAUDE_CODE_ENTRYPOINT: "cli", CLAUDE_CODE_SESSION_ATTENDED: "1" };

describe("s14 judge", () => {
  test("go via env", () => {
    const o = judge({ p: side(P, { prompt: "x" }), tui: side(T, { prompt: "x" }), platform: "linux" });
    expect(o.verdict).toBe("go");
    expect(o.numbers.signals).toMatchObject({ CLAUDE_CODE_ENTRYPOINT: { p: "sdk-cli", tui: "cli" } });
    expect(o.numbers).toMatchObject({ overrideVisible: true, interactive: "run", mcpEntrypoint: { p: "sdk-cli", tui: "cli" } });
    expect(o.notes).toContain("observed, undocumented; keep LOADOUT_HEADLESS=1 as an override");
  });
  test("no-go when identical", () => {
    const same = { CLAUDE_CODE_ENTRYPOINT: "cli", CLAUDE_CODE_SESSION_ATTENDED: "1" };
    const o = judge({ p: side({ ...same, LOADOUT_HEADLESS: "1" }, { prompt: "x" }), tui: side(same, { prompt: "x" }), platform: "linux" });
    expect(o.verdict).toBe("no-go");
    expect(o.notes.join()).toContain("no headless signal");
  });
  test("go via stdin key only on tui", () => {
    const same = { CLAUDE_CODE_ENTRYPOINT: "cli", CLAUDE_CODE_SESSION_ATTENDED: "1" };
    const o = judge({ p: side(same, { prompt: "x" }), tui: side(same, { prompt: "x", scratchpad_dir: "/s" }), platform: "linux" });
    expect(o.verdict).toBe("go");
    expect((o.numbers.stdinOnlyIn as any).tui).toContain("scratchpad_dir");
    expect(o.numbers.overrideVisible).toBe(false);
  });
  test("win32 skip", () => {
    const o = judge({ p: side(P, {}), tui: "not run on win32", platform: "win32" });
    expect(o.verdict).toBe("go");
    expect(o.numbers.interactive).toBe("not run on win32");
    expect(o.notes).toContain("interactive side n/a on win32 (no tmux); -p arm only");
    const bad = judge({ p: side({ CLAUDE_CODE_ENTRYPOINT: "cli" }, {}), tui: "not run on win32", platform: "win32" });
    expect(bad.verdict).toBe("no-go");
  });
  test("leaked secret throws", () => {
    expect(() => judge({ p: side({ ...P, CLAUDE_CODE_MESSAGING_TOKEN: "abc" }, {}), tui: side(T, {}), platform: "linux" })).toThrow(
      "harness: env dump leaked CLAUDE_CODE_MESSAGING_TOKEN",
    );
    expect(() => judge({ p: side({ ...P, CLAUDE_CODE_MESSAGING_TOKEN: "<redacted>" }, {}), tui: side(T, {}), platform: "linux" })).not.toThrow();
    expect(() => judge({ p: side(P, {}), tui: side({ ...T, CLAUDE_X_HEADERS: "Authorization: Bearer sk-ant-oat01-x" }, {}), platform: "linux" })).toThrow(
      "harness: env dump leaked a token value",
    );
  });
  test("missing hook record is a harness error", () => {
    expect(() => judge({ p: { hookCalls: [], mcpCalls: [] }, tui: side(T, {}), platform: "linux" })).toThrow("harness:");
  });
});
