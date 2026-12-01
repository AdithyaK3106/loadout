import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { readJsonWithBak, writeJsonAtomic } from "../../platform/fsx";
import { type Os, projectRoot, resolvePaths } from "../../platform/paths";
import { listPlugins, type Record_, stateFile } from "../plugins/migrate";
import { listLocalSkills, skillKey } from "../plugins/skills";

// What `loadout add` has already shown: a new thing gets default ticks and one notice, a seen one keeps the user's answer.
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

// One line for the session when something appeared that `loadout add` has not shown yet. Silent on any problem.
export async function newNotice(os: Os): Promise<string | undefined> {
  try {
    const paths = resolvePaths(os);
    const seen = await readSeen(paths.home);
    if (!seen) return undefined; // `loadout add` has never run: nothing counts as new
    const noticeFile = join(paths.home, "state", "noticed.json");
    const told = (await readJsonWithBak<{ ids?: string[] }>(noticeFile).catch(() => undefined))?.value?.ids ?? [];
    const managed = (await readJsonWithBak<Record_>(stateFile(paths.home)).catch(() => undefined))?.value ?? {};
    const plugins = (await listPlugins(paths)).filter((p) => p.enabled && p.skills.length && !managed[p.key]).map((p) => `plugin:${p.key}`);
    const skills = (await listLocalSkills(paths.claude, await projectRoot(paths.project, paths.claude))).map(skillKey).filter((k) => !managed[k]);
    const fresh = [...plugins, ...skills].filter((id) => !seen.has(id) && !told.includes(id));
    if (!fresh.length) return undefined;
    await writeJsonAtomic(noticeFile, { ids: [...told, ...fresh] });
    return `[loadout] Tell the user once: ${fresh.length} new plugin${fresh.length === 1 ? " or skill" : "s or skills"}. Run "loadout add" in a terminal.`;
  } catch {
    return undefined;
  }
}
