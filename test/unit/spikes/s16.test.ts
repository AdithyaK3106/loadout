import { describe, expect, test } from "bun:test";
import { delivered, found, judge, KS, s16, toolSearchListed } from "../../spikes/s16";

type Rec = Record<string, unknown>;
const use = (name: string): Rec => ({ type: "assistant", message: { content: [{ type: "tool_use", name, input: {} }] } });
const init = (tools: string[]): Rec => ({ type: "system", subtype: "init", tools });
const res = (): Rec => ({ type: "result", total_cost_usd: 0.01 });
const hit = (k: number): Rec[] => [use(`mcp__probe__probe_note_${k}`), res()];
const miss = (): Rec[] => [{ type: "assistant", message: { content: [{ type: "text", text: "saved" }] } }, res()];
const arm = (n: number): Rec[][] => KS.map((k, i) => (i < n ? hit(k) : miss()));
const resp = (output: string): Rec => ({ type: "system", subtype: "hook_response", hook_event: "UserPromptSubmit", outcome: "success", output });
const hookRec = [{ event: "UserPromptSubmit", stdin: "{}" }];

describe("s16 helpers", () => {
  test("found", () => {
    expect(found(hit(17), 17)).toBe(true);
    expect(found([use("probe_note_17")], 17)).toBe(false);
    expect(found(hit(16), 17)).toBe(false);
  });
  test("toolSearchListed", () => {
    expect(toolSearchListed([init(["Bash", "ToolSearch"])])).toBe(true);
    expect(toolSearchListed([init(["Bash"])])).toBe(false);
  });
  test("delivered", () => {
    expect(delivered([resp("... r17-abc ...")], hookRec, "r17-abc")).toBe(true);
    expect(delivered([resp("r17-abc")], [], "r17-abc")).toBe(false);
    expect(delivered([], hookRec, "r17-abc")).toBe(false);
    expect(delivered([resp("r99-abc")], hookRec, "r17-abc")).toBe(false);
    expect(delivered([use("mcp__probe__probe_note_17"), { type: "result", result: "r17-abc" }], hookRec, "r17-abc")).toBe(false);
  });
});

describe("s16 judge", () => {
  test("go", () => {
    const o = judge({ on: arm(10), off: arm(7), ks: KS });
    expect(o.verdict).toBe("go");
    expect(o.numbers).toMatchObject({ foundOn: 10, foundOff: 7 });
  });
  test("delivered but not called counts as not-found", () => {
    const o = judge({ on: arm(9), off: arm(0), ks: KS });
    expect(o.verdict).toBe("no-go");
    expect(o.numbers.foundOn).toBe(9);
  });
  test("full arm", () => {
    expect(judge({ on: arm(9), off: arm(9), full: arm(10), ks: KS }).numbers.foundFull).toBe(10);
  });
});

describe("s16 summarize", () => {
  const out = (n: number) => ({ verdict: "go" as const, notes: [], numbers: { foundOn: n, foundOff: 5, foundFull: 1 } });
  test("29/30 go", () => {
    const r = s16.summarize!([out(10), out(10), out(9)]);
    expect(r.result).toBe("go");
    expect(r.numbers).toMatchObject({ foundOnTotal: 29, foundOffTotal: 15, foundFullTotal: 3, onPrompts: 30 });
  });
  test("28/30 no-go", () => {
    expect(s16.summarize!([out(10), out(9), out(9)]).result).toBe("no-go");
  });
});
