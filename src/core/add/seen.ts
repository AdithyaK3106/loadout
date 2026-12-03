import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { readJsonWithBak, writeJsonAtomic } from "../../platform/fsx";
import { type Os, projectRoot, resolvePaths } from "../../platform/paths";
import { listPlugins, type Record_, stateFile } from "../plugins/migrate";
import { listLocalSkills, skillKey } from "../plugins/skills";

// What `loadout ai add` has already switched on or off: a new thing gets the default, a seen one keeps the user's answer.
const file = (home: string) => join(home, "state", "seen.json");

export async function readSeen(home: string): Promise<Set<string> | undefined> {
  const v = (await readJsonWithBak<{ ids?: unknown }>(file(home)).catch(() => undefined))?.value;
  return v && Array.isArray(v.ids) ? new Set(v.ids.filter((x): x is string => typeof x === "string")) : undefined;
}

export async function markSeen(home: string, ids: string[]): Promise<void> {
  const all = new Set([...((await readSeen(home)) ?? []), ...ids]);
  await mkdir(join(home, "state"), { recursive: true });
  await writeJsonAtomic(file(home), { ids: [...all] });
}
