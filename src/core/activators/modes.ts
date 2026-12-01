import { readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Registry } from "../types";

export const MAX_MODE_CHARS = 300;
const log = (m: string) => console.error(`loadout: ${m}`);

// Reads each inject mode's fixed text from the library. Registry text only; scout text never gets here (FR-S1).
export async function modeTexts(ids: string[], reg: Registry, home: string): Promise<{ id: string; text: string }[]> {
  const lib = await realpath(resolve(home, "library")).catch(() => resolve(home, "library"));
  const out: { id: string; text: string }[] = [];
  for (const id of ids) {
    try {
      const act = reg.items.get(id)?.activation as { mode?: { kind?: unknown; text_file?: unknown }; mode_text?: unknown } | undefined;
      const m = act?.mode;
      if (m?.kind !== "inject" || typeof m.text_file !== "string") throw new Error("not an inject mode");
      const inline = typeof act?.mode_text === "string" ? act.mode_text.replace(/\s+/g, " ").trim().slice(0, MAX_MODE_CHARS) : "";
      if (inline && !(await realpath(resolve(lib, m.text_file)).then(() => true, () => false))) { out.push({ id, text: inline }); continue; }
      const file = await realpath(resolve(lib, m.text_file)); // follows links, so a symlink out of the library is caught below
      const rel = relative(lib, file);
      if (rel === "" || rel.startsWith(".." + sep) || rel === ".." || isAbsolute(rel)) throw new Error("text_file escapes the library");
      const text = (await readFile(file, "utf8")).replace(/\s+/g, " ").trim().slice(0, MAX_MODE_CHARS);
      if (text) out.push({ id, text });
    } catch (e) {
      log(`skip mode ${id}: ${e instanceof Error ? e.message : e}`);
    }
  }
  return out;
}

// Mode ids a phase of this kind gets: registry modes among `ids` (active modes and enabled plugin names), minus those the mode suppresses for the kind.
export function phaseModeIds(kind: string, ids: string[], reg: Registry): string[] {
  return [...new Set(ids)].filter((id) => {
    const it = reg.items.get(id);
    const m = (it?.activation as { mode?: { suppress_phases?: unknown } } | undefined)?.mode;
    return it?.type === "mode" && !(Array.isArray(m?.suppress_phases) && m.suppress_phases.includes(kind));
  });
}
