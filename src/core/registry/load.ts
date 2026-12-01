import { readdir } from "node:fs/promises";
import path from "node:path";
import { RegistryItemSchema, type IndexEntry, type Registry, type RegistryItem } from "../types";

// ARCH §9.4: s skill, a agent, m MCP server, o mode, p piece.
const TYPE_CODE = { skill: "s", piece: "p", agent: "a", mode: "o", mcp: "m" } as const;

const activation = (i: RegistryItem) => (i.activation ?? {}) as Record<string, unknown>;

// Cut at a word, not inside one.
const brief = (text: string, max: number) => (text.length <= max ? text : text.slice(0, max + 1).replace(/\s+\S*$/, "").slice(0, max));

export function buildIndex(items: RegistryItem[]): IndexEntry[] {
  return items
    .filter((i): i is RegistryItem & { type: keyof typeof TYPE_CODE } => i.type in TYPE_CODE)
    // DOGFOOD #48: migrated skills are most of the index; their tags only repeat the id.
    .map((i) => [i.id, TYPE_CODE[i.type], i.trust === "community" ? brief(i.summary, 50) : i.summary.slice(0, 80), i.trust === "community" ? "" : i.tags.join(" "), i.phases.join(" "), (activation(i).mcp as { risk?: string } | undefined)?.risk === "write" ? "w" : ""]);
}

// shortcut: ~4 chars per token estimate, replace with a real tokenizer if the budget gets tight.
export function indexTokens(index: IndexEntry[]): number {
  return Math.ceil(JSON.stringify(index).length / 4);
}

// Items the user added themselves (plugin migration) live in <home>/registry/user-items and survive a reinstall.
export const userItemsDir = (home: string) => path.join(home, "registry", "user-items");

async function readItems(dir: string, into: Map<string, RegistryItem>, warnings: string[], tag = ""): Promise<void> {
  for (const f of (await readdir(dir).catch(() => [] as string[])).filter((x) => x.endsWith(".yaml")).sort()) {
    try {
      const item = RegistryItemSchema.parse(Bun.YAML.parse(await Bun.file(path.join(dir, f)).text()));
      if (into.has(item.id)) warnings.push(`${tag}${f}: duplicate id ${item.id}, keeping first`);
      else into.set(item.id, item);
    } catch (e) {
      warnings.push(`${tag}${f}: ${(e as Error).message.split("\n")[0]}`);
    }
  }
}

// `userDir` is read after the shipped items. A broken user item is reported in `userWarnings` and never blocks an install or a build.
export async function loadRegistry(dir: string, userDir?: string): Promise<Registry> {
  const items = new Map<string, RegistryItem>();
  const warnings: string[] = [];
  const userWarnings: string[] = [];
  const shipped = await readdir(dir); // a missing shipped registry is still an error
  void shipped;
  await readItems(dir, items, warnings);
  if (userDir) await readItems(userDir, items, userWarnings, "user-items/");
  const all = [...items.values()];
  // Smart-skip terms: a short prompt naming one routes. Community items (migrated plugins) give only their aliases: their tags are
  // generic words from skill names ("call", "plan") that would route every short follow-up (DOGFOOD #54).
  const terms = new Set(all.flatMap((i) => [...i.aliases, ...(i.trust === "community" ? [] : i.tags)]).map((t) => t.toLowerCase()));
  return { items, index: buildIndex(all), terms, warnings, userWarnings };
}
