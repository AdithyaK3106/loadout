import { describe, expect, test } from "bun:test";
import { applyOverrides, parseOverrides } from "../../../src/core/overrides";
import type { IntentPlan } from "../../../src/core/types";

const ids: Record<string, string> = { ponytail: "ponytail", caveman: "caveman", tdd: "obra/superpowers/test-driven-development", "test-driven-development": "obra/superpowers/test-driven-development" };
const res = (r: string) => ids[r.toLowerCase()];
const p = (s: string) => parseOverrides(s, res);

describe("parseOverrides", () => {
  test("plain prompt is untouched", () => expect(p("fix the login bug")).toMatchObject({ raw: false, route: false, force: [], clean: "fix the login bug" }));
  test("!raw at the start", () => expect(p("!raw what is 2+2")).toMatchObject({ raw: true, clean: "what is 2+2" }));
  test("+route and +fast at the end", () => expect(p("fix it +route +fast")).toMatchObject({ route: true, fast: true, clean: "fix it" }));
  test("+id and -id resolve via alias", () => {
    const o = p("+tdd -caveman add a parser");
    expect(o.force).toEqual(["obra/superpowers/test-driven-development"]);
    expect(o.suppress).toEqual(["caveman"]);
    expect(o.clean).toBe("add a parser");
  });
  test("unknown refs are plain text", () => {
    expect(p("+nothing add a parser").clean).toBe("+nothing add a parser");
    expect(p("score is +1 and -ish").force).toEqual([]);
  });
  test("tokens in the middle are not overrides", () => expect(p("please +ponytail this and that").force).toEqual([]));
  test("override-only lines are removed", () => {
    const o = p("build the thing\n+ponytail -caveman\nthanks");
    expect(o.force).toEqual(["ponytail"]);
    expect(o.clean).toBe("build the thing\nthanks");
  });
  test("a mixed line is not consumed whole", () => expect(p("a\n+ponytail but words\nb").force).toEqual([]));
  test("profile and model", () => {
    const o = p("+strict +model:code=opus refactor auth");
    expect(o.profile).toBe("strict");
    expect(o.models).toEqual({ code: "opus" });
    expect(p("+model:code=gpt4 x").models).toEqual({});
  });
  test("use <framework> at either end", () => {
    expect(p("use gsd for this project").mode2).toBe("gsd");
    expect(p("build this, use superpowers").mode2).toBe("superpowers");
    expect(p("we use gsd in the middle of a sentence ok").mode2).toBeUndefined();
  });
  test("+split forces a split; +splitx is plain text", () => {
    expect(p("add a parser +split")).toMatchObject({ split: true, clean: "add a parser" });
    expect(p("add a parser +splitx")).toMatchObject({ clean: "add a parser +splitx" });
    expect(p("add a parser +splitx").split).toBeUndefined();
  });
  test("only overrides leaves an empty prompt", () => expect(p("+route").clean).toBe(""));
});

const plan = (items: string[], confidence = 0.9, modes?: Record<string, "on" | "off">): IntentPlan => ({
  tier: "small", phases: [{ key: "p1", kind: "task", goal: "g", size: "S", items, depends_on: [] }], risk: [], reasons: {}, confidence, ...(modes ? { modes } : {}),
});
const mode = (id: string) => id === "caveman" || id === "ponytail";
const o = (s: string) => p(s);

describe("applyOverrides", () => {
  test("no overrides returns the same plan", () => { const x = plan(["a"]); expect(applyOverrides(x, o("hi"), mode)).toBe(x); });
  test("force adds skills, suppress removes", () => {
    const r = applyOverrides(plan(["a", "obra/superpowers/test-driven-development"]), o("+ponytail -tdd go"), mode);
    expect(r.phases[0]!.items).toEqual(["a"]);
    expect(r.modes).toEqual({ ponytail: "on" });
  });
  test("suppressing a mode turns it off", () => expect(applyOverrides(plan([], 0.9, { caveman: "on" }), o("-caveman go"), mode).modes).toEqual({ caveman: "off" }));
  test("forced beats low confidence and drops the scout's other picks", () => {
    const r = applyOverrides(plan(["a"], 0.2, { caveman: "on" }), o("+tdd +ponytail go"), mode);
    expect(r.confidence).toBe(0.5);
    expect(r.phases[0]!.items).toEqual(["obra/superpowers/test-driven-development"]);
    expect(r.modes).toEqual({ ponytail: "on" });
  });
  test("suppress wins over force of the same id", () => expect(applyOverrides(plan([]), o("+ponytail -ponytail go"), mode).modes).toEqual({ ponytail: "off" }));
});

describe("review fixes", () => {
  test("trailing whitespace, CRLF and leading space do not hide tokens", () => {
    expect(p("fix bug !raw ").raw).toBe(true);
    expect(p("fix bug !raw\r").raw).toBe(true);
    expect(p("fix bug +route\n").route).toBe(true);
    expect(p(" +route fix").route).toBe(true);
  });
  test("override-looking lines inside a code fence are text", () => {
    const o = p("fix this\n```\n-caveman\n!raw\n```\nplease");
    expect(o.suppress).toEqual([]);
    expect(o.raw).toBe(false);
    expect(o.clean).toContain("-caveman");
  });
});
test("events: plain 'token budget' text is kept, real secrets go", async () => {
  const { redact } = await import("../../../src/core/events");
  expect(redact("token budget exceeded")).toBe("token budget exceeded");
  expect(redact("api_key=abc123 and Bearer abcdefgh12345")).not.toMatch(/abc123|abcdefgh/);
});
