import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadCard, newCard, readyCard, saveCard } from "../../../../src/core/cards/store";
import type { RegistryItem } from "../../../../src/core/types";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const home = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "cards-")); dirs.push(d); return d; };
const item = (commit: string) => ({ id: "obra/superpowers/tdd", source: { commit } }) as unknown as RegistryItem;
const A = "a".repeat(40), B = "b".repeat(40);

test("a card is used only when verified, at least as good as the full skill, and made from the current commit", async () => {
  const h = home();
  const c = newCard(item(A), "Write the failing test first.", new Date(0));
  await saveCard(h, c);
  expect(await loadCard(h, c.id)).toEqual(c);
  expect(await readyCard(h, item(A))).toBeUndefined(); // not verified
  await saveCard(h, { ...c, verified: { at: "t", card: { passed: 5, of: 6 }, full: { passed: 6, of: 6 } } });
  expect(await readyCard(h, item(A))).toBeUndefined(); // worse than the full skill
  await saveCard(h, { ...c, verified: { at: "t", card: { passed: 6, of: 6 }, full: { passed: 6, of: 6 } } });
  expect((await readyCard(h, item(A)))?.text).toBe("Write the failing test first.");
  expect(await readyCard(h, item(B))).toBeUndefined(); // upstream moved on: stale
});

test("shipped cards are installed for items whose commit they match, once the library copy exists", async () => {
  const { seedCards, cardDir } = await import("../../../../src/core/cards/store");
  const h = home();
  const shipped = path.join(h, "shipped");
  fs.mkdirSync(shipped);
  const good = { ...newCard(item(A), "CARD", new Date(0)), verified: { at: "t", card: { passed: 3, of: 3 }, full: { passed: 3, of: 3 } } };
  fs.writeFileSync(path.join(shipped, "a.json"), JSON.stringify(good));
  const items = new Map([[item(A).id, { ...item(A), summary: "s" }]]);
  expect(await seedCards(h, items, shipped)).toEqual([]); // no library copy yet
  const lib = path.join(h, "library", "obra__superpowers__tdd");
  fs.mkdirSync(lib, { recursive: true });
  fs.writeFileSync(path.join(lib, "SKILL.md"), "---\ndescription: Test first\n---\nfull\n");
  expect(await seedCards(h, items, shipped)).toEqual([item(A).id]);
  expect(fs.readFileSync(path.join(cardDir(h, item(A).id), "SKILL.md"), "utf8")).toContain('description: "Test first"');
  expect(await seedCards(h, new Map([[item(B).id, item(B)]]), shipped)).toEqual([]); // a card for another commit is not used
});
