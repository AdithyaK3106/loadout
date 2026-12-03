import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { readJsonWithBak, writeJsonAtomic } from "../../platform/fsx";
import { mkdir } from "node:fs/promises";
import { withLock } from "../../platform/locks";
import type { FixUndo } from "../ai/fix";

// What each `add` or `set` changed, newest last, so `undo` can reverse it.
export interface Run {
  at: string;
  id?: string;
  group?: string; // entries sharing a group are one undo step
  adopted: string[];
  undone: string[];
  catalog?: { added: string[]; removed: string[] };
  set?: { path: string; before: unknown };
  items?: string[]; // own add-ons installed by `ai add --from`
  fix?: FixUndo;
  update?: { from: string; to: string };
}
const MAX = 100;
const file = (home: string) => join(home, "state", "add-history.json");

export async function readHistory(home: string): Promise<Run[]> {
  const v = (await readJsonWithBak<{ runs?: Run[] }>(file(home)).catch(() => undefined))?.value?.runs;
  return Array.isArray(v) ? v : [];
}

async function change(home: string, fn: (runs: Run[]) => Run[]): Promise<void> {
  await mkdir(join(home, "state"), { recursive: true });
  await withLock(file(home), "add-history", async () => writeJsonAtomic(file(home), { runs: fn(await readHistory(home)).slice(-MAX) }));
}

export const pushRun = (home: string, run: Run) => change(home, (r) => [...r, run]);
export const popRun = async (home: string): Promise<Run | undefined> => {
  let top: Run | undefined;
  await change(home, (r) => ((top = r.at(-1)), r.slice(0, -1)));
  return top;
};

export const newId = () => randomBytes(4).toString("hex");
export const groupOf = (r: Run) => r.group ?? r.id ?? r.at;
export const removeRuns = (home: string, gone: Run[]) => {
  const ids = new Set(gone.map((g) => JSON.stringify(g)));
  return change(home, (r) => r.filter((x) => !ids.has(JSON.stringify(x))));
};
