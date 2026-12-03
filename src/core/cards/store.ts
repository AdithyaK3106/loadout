import { mkdir, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { writeFileAtomic } from "../../platform/fsx";
import { libraryDir, linkName } from "../activators/skills";
import { libKey, type RegistryItem } from "../types";

// DOGFOOD #44: a skill's short card replaces the full SKILL.md everywhere once a side-by-side test shows it does as well.
// The full file stays in the library (hash checks, licenses, re-making the card) but is never loaded.
export const MAX_CARD_CHARS = 1500;
export interface Score { passed: number; of: number }
export interface Card { id: string; commit: string; text: string; made_at: string; verified?: { at: string; card: Score; full: Score } }

// Inside the library: links may only point there (WR-07). "_cards" cannot clash with an item folder (ids have no leading "_").
export const cardDir = (home: string, id: string) => join(home, "library", "_cards", libKey(id));
const commitOf = (item: RegistryItem) => item.source?.commit ?? "";

export async function loadCard(home: string, id: string): Promise<Card | undefined> {
  try {
    const c = JSON.parse(await readFile(join(cardDir(home, id), "card.json"), "utf8")) as Card;
    return c.id === id && typeof c.text === "string" ? c : undefined;
  } catch {
    return undefined;
  }
}

// A card is used only when it passed its test and was made from the skill's current upstream commit.
// Missing or malformed scores never pass, and an untested card (nothing scored) never passes.
export const passes = (c: Card) => {
  const v = c.verified;
  return typeof v?.card?.passed === "number" && typeof v.full?.passed === "number" && typeof v.full.of === "number" && v.full.of > 0 && v.card.passed >= v.full.passed;
};
// The skill's own front-matter description; a block scalar (`>`, `|`) or nothing falls back to the registry summary.
export const descriptionOf = (md: string, fallback: string) => {
  const v = /^description:[ \t]*(.+)$/m.exec(/^---\r?\n([\s\S]*?)\r?\n---/.exec(md)?.[1] ?? "")?.[1]?.trim().replace(/^["']|["']$/g, "");
  return !v || /^[>|][+-]?$/.test(v) ? fallback : v;
};
export async function readyCard(home: string, item: RegistryItem): Promise<Card | undefined> {
  const c = await loadCard(home, item.id);
  return c && c.commit === commitOf(item) && passes(c) ? c : undefined;
}

// SKILL.md for the main session's linked lo-* skill: the card, plus where the full guide lives.
export const skillMd = (name: string, description: string, c: Card, full: string) =>
  `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n\n${c.text.trim()}\n\nFull guide, only if this card is not enough: ${full}\n`;

export async function saveCard(home: string, c: Card, skill?: string): Promise<void> {
  const dir = cardDir(home, c.id);
  await mkdir(dir, { recursive: true });
  await writeFileAtomic(join(dir, "card.json"), `${JSON.stringify(c, null, 2)}\n`);
  if (skill) await writeFileAtomic(join(dir, "SKILL.md"), skill);
}

export const newCard = (item: RegistryItem, text: string, now: Date): Card => ({ id: item.id, commit: commitOf(item), text: text.trim().slice(0, MAX_CARD_CHARS), made_at: now.toISOString() });

// Cards that ship with the registry (<registry>/cards/<id>.json, tested when they were made) are installed for items whose upstream
// commit they match, so users do not pay to make them. A local card made from the same commit is kept.
export async function seedCards(home: string, items: Map<string, RegistryItem>, shipped: string): Promise<string[]> {
  const done: string[] = [];
  for (const f of await readdir(shipped).catch(() => [] as string[])) {
    if (!f.endsWith(".json")) continue;
    const c = await readFile(join(shipped, f), "utf8").then((t) => JSON.parse(t) as Card, () => undefined);
    const item = c && items.get(c.id);
    if (!c || !item || typeof c.text !== "string" || c.commit !== commitOf(item) || !passes(c)) continue;
    if (await readyCard(home, item)) continue;
    const full = join(libraryDir(home, item.id), "SKILL.md");
    const text = await readFile(full, "utf8").catch(() => undefined);
    if (!text) continue; // the library copy comes first (loadout library sync)
    await saveCard(home, c, skillMd(linkName(item.id), descriptionOf(text, item.summary), c, full));
    done.push(item.id);
  }
  return done;
}
