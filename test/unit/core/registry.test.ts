import { describe, expect, test } from "bun:test";
import { mkdtemp, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { indexTokens, loadRegistry } from "../../../src/core/registry/load";
import { IntentPlanSchema } from "../../../src/core/types";

const SEED = path.resolve(import.meta.dir, "../../../registry/items");
const ITEM = (id: string) => `id: ${id}\ntype: skill\nname: X\nsummary: s\ntrust: vetted\ntier: dormant\nactivation: { skill: { path: x } }\n`;

describe("registry", () => {
  test("seed loads 19 items, no warnings, index of 19 s/p/a/o/m entries within budget", async () => {
    const r = await loadRegistry(SEED);
    expect(r.items.size).toBe(19);
    expect(r.warnings).toEqual([]);
    expect(r.index.length).toBe(19);
    expect(new Set(r.index.map((e) => e[1]))).toEqual(new Set(["s", "p", "a", "o", "m"]));
    expect(indexTokens(r.index)).toBeLessThanOrEqual(3500);
    expect(r.terms.has("pytest")).toBe(true);
    expect(r.terms.has("code")).toBe(false); // DOGFOOD #54: "i restarted claude code" is not a technical term
  });

  // Modes carry their own one-line text and need no upstream file.
  test("DOGFOOD #77: every skill, piece and agent in the seed has a pinned source to sync from", async () => {
    const r = await loadRegistry(SEED);
    const unpinned = [...r.items.values()].filter((i) => ["skill", "piece", "agent"].includes(i.type) && !i.source).map((i) => i.id);
    expect(unpinned).toEqual([]);
  });

  test("DOGFOOD #48: community items are brief in the scout index: no tags (the id says them), summary cut at a word", async () => {
    const d = await mkdtemp(path.join(tmpdir(), "reg-"));
    await writeFile(path.join(d, "a.yaml"), ITEM("a/b"));
    const u = await mkdtemp(path.join(tmpdir(), "reg-u-"));
    await writeFile(path.join(u, "c.yaml"), `id: plugin/sales-x/call-prep\ntype: skill\nname: call-prep\nsummary: Prepare for a sales call with account context and a suggested agenda for the meeting\ntags: [sales, call, prep]\ntrust: community\ntier: dormant\nactivation: { skill: { path: x } }\n`);
    const r = await loadRegistry(d, u);
    const e = r.index.find((x) => x[0] === "plugin/sales-x/call-prep")!;
    expect(e[2]).toBe("Prepare for a sales call with account context and");
    expect(e[3]).toBe("");
  });

  test("DOGFOOD #54: community items add only their aliases to the smart-skip terms, not their generic tags", async () => {
    const d = await mkdtemp(path.join(tmpdir(), "reg-"));
    await writeFile(path.join(d, "a.yaml"), ITEM("a/b"));
    const u = await mkdtemp(path.join(tmpdir(), "reg-u-"));
    await writeFile(path.join(u, "c.yaml"), `id: plugin/sales-x/call-prep\ntype: skill\nname: call-prep\nsummary: s\naliases: [call-prep]\ntags: [sales, call, prep]\ntrust: community\ntier: dormant\nactivation: { skill: { path: x } }\n`);
    const r = await loadRegistry(d, u);
    expect(r.terms.has("call-prep")).toBe(true);
    expect(r.terms.has("call")).toBe(false);
  });

  test("invalid item is skipped with one warning", async () => {
    const d = await mkdtemp(path.join(tmpdir(), "reg-"));
    await writeFile(path.join(d, "good.yaml"), ITEM("a/b"));
    await writeFile(path.join(d, "bad.yaml"), "id: nope\n");
    const r = await loadRegistry(d);
    expect(r.items.size).toBe(1);
    expect(r.warnings.length).toBe(1);
  });

  test("duplicate id warns, first wins", async () => {
    const d = await mkdtemp(path.join(tmpdir(), "reg-"));
    await writeFile(path.join(d, "1.yaml"), ITEM("a/b"));
    await writeFile(path.join(d, "2.yaml"), ITEM("a/b").replace("name: X", "name: Y"));
    const r = await loadRegistry(d);
    expect(r.warnings.length).toBe(1);
    expect(r.items.get("a/b")!.name).toBe("X");
  });

  test("seed activation paths exist in the fixture library", async () => {
    const r = await loadRegistry(SEED);
    for (const i of r.items.values()) {
      const p = (i.activation.skill as { path?: string } | undefined)?.path;
      if (p) expect(await readFile(path.resolve(SEED, "../../test/fixtures/library", p, "SKILL.md"), "utf8")).toContain("name:");
    }
  });
});

describe("IntentPlanSchema", () => {
  const ok = { tier: "small", phases: [{ key: "p1", kind: "task", goal: "do it", size: "S", items: [], depends_on: [] }], risk: [], reasons: {}, confidence: 0.5 };
  test("accepts valid, rejects long goal and bad confidence", () => {
    expect(IntentPlanSchema.safeParse(ok).success).toBe(true);
    const long = { ...ok, phases: [{ ...ok.phases[0], goal: Array(21).fill("w").join(" ") }] };
    expect(IntentPlanSchema.safeParse(long).success).toBe(false);
    expect(IntentPlanSchema.safeParse({ ...ok, confidence: 1.5 }).success).toBe(false);
    expect(IntentPlanSchema.safeParse({ ...ok, reasons: { a: Array(13).fill("w").join(" ") } }).success).toBe(false);
  });
});
