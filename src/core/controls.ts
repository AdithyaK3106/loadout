import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { mkdir } from "node:fs/promises";
import { readJsonWithBak, writeJsonAtomic } from "../platform/fsx";
import { withLock } from "../platform/locks";

export interface Controls { off: { global: boolean; projects: string[] }; pins: { global: string[]; projects: Record<string, string[]> }; trusted: string[]; catalogOff?: string[]; agyOff?: string[] }

export const emptyControls = (): Controls => ({ off: { global: false, projects: [] }, pins: { global: [], projects: {} }, trusted: [] });
const file = (home: string) => join(home, "state", "controls.json");
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").slice(0, 500) : []);

// Lenient: a missing, corrupt or odd file means "no controls" (fail open).
export async function readControls(home: string, strict = false): Promise<Controls> {
  try {
    const v = (await readJsonWithBak<Partial<Controls>>(file(home)))?.value;
    if (!v || typeof v !== "object") return emptyControls();
    const projects: Record<string, string[]> = {};
    for (const [k, ids] of Object.entries(v.pins?.projects ?? {})) projects[k] = strs(ids);
    return { off: { global: v.off?.global === true, projects: strs(v.off?.projects) }, pins: { global: strs(v.pins?.global), projects }, trusted: strs(v.trusted), ...(Array.isArray(v.catalogOff) ? { catalogOff: strs(v.catalogOff) } : {}), ...(Array.isArray(v.agyOff) ? { agyOff: strs(v.agyOff) } : {}) };
  } catch (e) {
    if (strict) throw e; // a write never starts from "nothing" when the file exists but cannot be read
    return emptyControls();
  }
}

export async function updateControls(home: string, fn: (c: Controls) => void): Promise<Controls> {
  await mkdir(join(home, "state"), { recursive: true });
  return withLock(file(home), "controls", async () => {
    const c = await readControls(home, true);
    fn(c);
    await writeJsonAtomic(file(home), c);
    return c;
  });
}

const norm = (p: string) => resolve(p);
// A project switched off covers its subfolders too.
export const isOff = (c: Controls, project: string) => c.off.global || c.off.projects.some((d) => { const r = relative(norm(d), norm(project)); return r === "" || (r !== ".." && !r.startsWith(`..${sep}`) && !isAbsolute(r)); });
export const pinsFor = (c: Controls, project: string) => [...new Set([...c.pins.global, ...(c.pins.projects[norm(project)] ?? c.pins.projects[project] ?? [])])];

const add = (list: string[], v: string) => (list.includes(v) ? list : [...list, v]);
const del = (list: string[], v: string) => list.filter((x) => x !== v);

export const setOff = (home: string, project: string | null, off: boolean) =>
  updateControls(home, (c) => {
    if (project === null) c.off.global = off;
    else c.off.projects = off ? add(c.off.projects, norm(project)) : del(c.off.projects, norm(project));
  });

export const setPin = (home: string, id: string, project: string | null, on: boolean) =>
  updateControls(home, (c) => {
    if (project === null) c.pins.global = on ? add(c.pins.global, id) : del(c.pins.global, id);
    else c.pins.projects[norm(project)] = on ? add(c.pins.projects[norm(project)] ?? [], id) : del(c.pins.projects[norm(project)] ?? [], id);
  });

// The catalog items switched off with `loadout ai add` are stored, so one added in a later release is used like any other.
// The user's own items are only in the list when they were switched off by name (`ai add --off`).
export const selected = (c: Controls, item: { id: string; trust: string }) => !c.catalogOff?.includes(item.id);
export const setCatalog = (home: string, off: string[]) => updateControls(home, (c) => void (c.catalogOff = [...new Set(off)]));

// Antigravity has its own ticks over the same library, user items included. Before they are chosen, nothing that
// downloads and runs a server is used.
export const selectedAgy = (c: Controls, item: { id: string; type: string }) => (c.agyOff ? !c.agyOff.includes(item.id) : item.type !== "mcp");
export const setAgyOff = (home: string, off: string[]) => updateControls(home, (c) => void (c.agyOff = [...new Set(off)]));

export const setTrust = (home: string, id: string, on: boolean) => updateControls(home, (c) => void (c.trusted = on ? add(c.trusted, id) : del(c.trusted, id)));
