import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type Ask, makeCard } from "../../../../src/core/cards/make";
import { cardDir, readyCard } from "../../../../src/core/cards/store";
import type { RegistryItem } from "../../../../src/core/types";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const item = { id: "obra/superpowers/tdd", name: "TDD", summary: "s", source: { commit: "a".repeat(40) } } as unknown as RegistryItem;
const world = () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "mk-"));
  dirs.push(home);
  const lib = path.join(home, "library", "obra__superpowers__tdd");
  fs.mkdirSync(lib, { recursive: true });
  fs.writeFileSync(path.join(lib, "SKILL.md"), "---\nname: tdd\ndescription: Test first\n---\nFULL TEXT\n");
  return home;
};
// Fake model: the card answer passes `cardPass` of 2 rules per task, the full skill passes both.
const fake = (cardPass: number): Ask => (async (input: string, schema: any, o: any) => {
  const keys = Object.keys(schema.properties);
  if (keys[0] === "card") return { value: { card: "CARD TEXT" }, costUsd: 0.01 };
  if (keys[0] === "tasks") return { value: { tasks: [{ prompt: "t1", rules: ["r1", "r2"] }, { prompt: "t2", rules: ["r1", "r2"] }] }, costUsd: 0.01 };
  if (keys[0] === "answer") return { value: { answer: o.system.includes("CARD TEXT") ? "card" : "full" }, costUsd: 0.01 };
  const which = input.includes("<answer>\ncard") ? "card" : "full";
  return { value: { passed: which === "full" ? [true, true] : [true, true].map((_, i) => i < cardPass) }, costUsd: 0.01 };
}) as Ask;

test("a card that does as well as the full skill is saved with a SKILL.md and becomes ready", async () => {
  const home = world();
  const r = await makeCard(home, item, fake(2));
  expect(r).toMatchObject({ ok: true, card: { verified: { card: { passed: 4, of: 4 }, full: { passed: 4, of: 4 } } } });
  expect(r.costUsd).toBeGreaterThan(0);
  expect((await readyCard(home, item))?.text).toBe("CARD TEXT");
  const md = fs.readFileSync(path.join(cardDir(home, item.id), "SKILL.md"), "utf8");
  expect(md).toContain("name: lo-obra-superpowers-tdd");
  expect(md).toContain("CARD TEXT");
  expect(md).toContain("only if this card is not enough");
});

test("a card that does worse is kept for the record but never used", async () => {
  const home = world();
  const r = await makeCard(home, item, fake(1));
  expect(r.ok).toBe(false);
  expect(r.why).toContain("card scored 2/4, full skill 4/4");
  expect(await readyCard(home, item)).toBeUndefined();
  expect(fs.existsSync(path.join(cardDir(home, item.id), "SKILL.md"))).toBe(false);
});

test("no library content: nothing is asked", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "mk-"));
  dirs.push(home);
  const r = await makeCard(home, item, (() => { throw new Error("asked"); }) as unknown as Ask);
  expect(r).toMatchObject({ ok: false, costUsd: 0 });
});
