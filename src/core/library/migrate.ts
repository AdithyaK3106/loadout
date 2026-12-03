import { lstat, mkdir, rename } from "node:fs/promises";
import { join } from "node:path";
import { legacyLibKey, libKey } from "../types";

export type LibraryMigration = { renamed: { from: string; to: string }[]; collisions: { legacy: string; ids: string[] }[] };

const exists = (p: string) => lstat(p).then((s) => s, () => null);

// Moves pre-fix library copies (`__` names) to the current libKey. Never overwrites or deletes; skips symlinks; idempotent.
export async function migrateLibraryKeys(home: string, ids: string[]): Promise<LibraryMigration> {
  const byLegacy = new Map<string, Set<string>>();
  for (const id of ids) byLegacy.set(legacyLibKey(id), (byLegacy.get(legacyLibKey(id)) ?? new Set()).add(id));
  const out: LibraryMigration = { renamed: [], collisions: [] };
  const lib = join(home, "library");
  for (const [legacy, set] of byLegacy) {
    const [id] = set;
    if (set.size > 1) {
      out.collisions.push({ legacy, ids: [...set] });
      continue;
    }
    const key = libKey(id!);
    if (key === legacy) continue;
    for (const [a, b] of [[legacy, key], [`${legacy}.md`, `${key}.md`], [join("_cards", legacy), join("_cards", key)]] as const) {
      const from = join(lib, a);
      const to = join(lib, b);
      const src = await exists(from);
      if (!src || src.isSymbolicLink() || (await exists(to))) continue;
      await mkdir(join(lib, "_cards"), { recursive: true });
      await rename(from, to);
      out.renamed.push({ from, to });
    }
  }
  return out;
}
