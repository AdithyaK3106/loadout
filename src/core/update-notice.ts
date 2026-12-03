import { join } from "node:path";
import { readJsonWithBak, writeJsonAtomic } from "../platform/fsx";
import { type Os, realOs, resolvePaths } from "../platform/paths";
import { mkdir } from "node:fs/promises";
import { loadSettings } from "./settings";
import { npmGuard } from "./install/npm";
import { newer } from "./update";

// A line at session start when a newer release exists. The check runs in the gateway (never in a hook, which must be fast),
// at most once a day; the notice itself is shown once per new version and can be switched off (updates.notice).
const DAY = 24 * 3_600_000;
interface Cache { checked_at?: number; latest?: string; told?: string }
const file = (home: string) => join(home, "state", "update-notice.json");
const read = async (home: string) => (await readJsonWithBak<Cache>(file(home)).catch(() => undefined))?.value ?? {};
async function write(home: string, patch: Cache): Promise<void> {
  await mkdir(join(home, "state"), { recursive: true });
  await writeJsonAtomic(file(home), { ...(await read(home)), ...patch });
}

export async function refreshUpdate(os: Os, o: { check: () => Promise<string>; now?: number }): Promise<void> {
  const { home } = resolvePaths(os);
  const now = o.now ?? Date.now();
  const c = await read(home);
  if (c.checked_at !== undefined && now - c.checked_at < DAY) return;
  await write(home, { checked_at: now }); // a failed try also waits a day
  try {
    await write(home, { latest: await o.check() });
  } catch {}
}

export async function updateNotice(os: Os = realOs(), current: string, exe: string = process.execPath): Promise<string | undefined> {
  try {
    const { home } = resolvePaths(os);
    if (!(await loadSettings(home)).settings.updates.notice) return undefined;
    const c = await read(home);
    if (!c.latest || !newer(c.latest, current) || c.told === c.latest) return undefined;
    await write(home, { told: c.latest });
    const how = npmGuard("self-update", exe) ? "npm install -g getloadout@latest, then loadout install" : "loadout ai update";
    return `[loadout] Tell the user once, in one line: loadout ${c.latest} is available (this is ${current}). Only after they say yes, run: ${how}. To switch this notice off: loadout ai set update_notice no`;
  } catch {
    return undefined;
  }
}
