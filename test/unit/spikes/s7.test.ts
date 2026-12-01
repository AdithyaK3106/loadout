import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import { judge, listItem, type JudgeInput } from "../../spikes/s7";

// Real output captured from a $0 sandbox run on Claude Code 2.1.323 (D-07).
const read = (n: string) => fs.readFileSync(new URL(`./fixtures/s7/${n}`, import.meta.url), "utf8");
const names = (n: string): string[] => JSON.parse(read(n).split("\n")[0]!).plugins.map((p: { name: string }) => p.name);
const real = (): JudgeInput => ({
  afterDisable: JSON.parse(read("cli.afterDisable.txt")),
  afterUpdate: JSON.parse(read("cli.afterUpdate.txt")),
  initDisabled: names("disabled.init.jsonl"),
  initUpdated: names("updated.init.jsonl"),
  ghost: false,
  manualDisableWorks: null,
});
const withEnabled = (list: unknown) => (list as Record<string, unknown>[]).map((x) => ({ ...x, enabled: true }));

describe("S7 judge", () => {
  test("real capture: disabled plugin stays disabled", () => {
    const o = judge(real());
    expect(o.numbers.verdicts).toEqual({ disableSurvivesRestart: "go", disableSurvivesUpdate: "go", syncedOverrideKept: "go" });
    expect(o.verdict).toBe("go");
    expect(o.numbers.accountSync).toBe("unreachable");
  });
  test("positive control: the enabled init lists lo-test", () => {
    expect(names("installed.init.jsonl")).toContain("lo-test");
  });
  test("afterUpdate enabled true is no-go and reports manualDisableWorks", () => {
    const o = judge({ ...real(), afterUpdate: withEnabled(real().afterUpdate), manualDisableWorks: true });
    expect((o.numbers.verdicts as any).disableSurvivesUpdate).toBe("no-go");
    expect(o.verdict).toBe("no-go");
    expect(o.numbers.manualDisableWorks).toBe(true);
  });
  test("updated init listing lo-test is no-go despite list saying disabled", () => {
    const o = judge({ ...real(), initUpdated: names("installed.init.jsonl") });
    expect((o.numbers.verdicts as any).disableSurvivesUpdate).toBe("no-go");
  });
  test("restart init listing lo-test is no-go", () => {
    const o = judge({ ...real(), initDisabled: names("installed.init.jsonl") });
    expect((o.numbers.verdicts as any).disableSurvivesRestart).toBe("no-go");
  });
  test.each([true, undefined])("ghost %p is no-go", (ghost) => {
    const o = judge({ ...real(), ghost });
    expect((o.numbers.verdicts as any).syncedOverrideKept).toBe("no-go");
    expect(o.numbers.accountSync).toBe("unreachable");
  });
  // WR-09: what cli() returns when stdout is not JSON (an update notice before it), or the list lacks the plugin.
  test("unparseable or incomplete list output is a harness error, not a no-go", () => {
    expect(listItem(JSON.parse(read("cli.afterDisable.txt")), "afterDisable")).toMatchObject({ id: "lo-test@lo-mk", enabled: false });
    let parsed: unknown;
    try {
      parsed = JSON.parse("Update available: 2.1.324\n" + read("cli.afterDisable.txt"));
    } catch {}
    for (const bad of [parsed, [], [{ id: "other@x" }], {}]) expect(() => listItem(bad, "afterDisable")).toThrow("harness:");
  });
});
