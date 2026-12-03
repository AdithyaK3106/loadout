import { type Os, resolvePaths } from "../../platform/paths";
import { undoFix } from "../ai/fix";
import { undoUpdate, usable } from "../ai/update";
import type { Run as ClaudeRun } from "../install/install";
import { setRaw } from "../settings";
import { monthKey, setIgnore } from "../spend";
import type { UpdateOpts } from "../update";
import { applyChanges, planChanges } from "./apply";
import { listChoices } from "./choices";
import { removeOwn } from "./from";
import { groupOf, readHistory, removeRuns, type Run } from "./history";

export interface Group { id: string; at: string; runs: Run[] }

export async function groups(home: string): Promise<Group[]> {
  const by = new Map<string, Group>();
  for (const r of await readHistory(home)) {
    const g = by.get(groupOf(r)) ?? { id: groupOf(r), at: r.at, runs: [] };
    g.runs.push(r);
    by.delete(g.id); // a group moves to the place of its newest change
    by.set(g.id, g);
  }
  return [...by.values()];
}

// What undoing a repair or an update needs from outside; the real ones are used when not given.
export interface UndoDeps { run?: ClaudeRun; update?: () => UpdateOpts }

async function undoRun(os: Os, run: Run, deps: UndoDeps): Promise<{ errors: string[]; notes: string[] }> {
  if (run.fix) return undoFix(os, run.fix, deps.run);
  if (run.update) {
    try {
      await undoUpdate(usable(deps.update));
      return { errors: [], notes: [`back on ${run.update.from}`] };
    } catch (e) {
      return { errors: [e instanceof Error ? e.message : String(e)], notes: [] };
    }
  }
  if (run.set) {
    const r = run.set.path === "ignore_spend_cap" ? (monthKey(Date.parse(run.at)) === monthKey() && (await setIgnore(resolvePaths(os).home, run.set.before === true)), { ok: true as const }) : await setRaw(resolvePaths(os).home, run.set.path, run.set.before);
    return { errors: r.ok ? [] : [`${run.set.path}: ${r.error}`], notes: [] };
  }
  const added = run.catalog?.added ?? [];
  const removed = run.catalog?.removed ?? [];
  const rows = await listChoices(os);
  const wanted = rows.map((r) => ({
    ...r,
    on: run.adopted.includes(r.key) ? false : run.undone.includes(r.key) ? true : added.includes(r.key) ? false : removed.includes(r.key) ? true : r.was,
    // a plugin put back is put back whole, as it was ticked before
    children: r.children?.map((k) => ({ ...k, on: run.undone.includes(r.key) ? true : k.on })),
  }));
  const plan = planChanges(wanted);
  // Ids the choices do not list (the user's own add-ons) still go back.
  const listed = new Set(rows.map((r) => r.key));
  const hidden = [...added, ...removed].filter((id) => !listed.has(id));
  if (hidden.length) {
    const off = new Set(plan.catalog?.off ?? rows.filter((r) => r.kind === "catalog" && !r.was).map((r) => r.key));
    for (const id of added.filter((i) => !listed.has(i))) off.add(id);
    plan.catalog = { off: [...off], added: plan.catalog?.added ?? [], removed: plan.catalog?.removed ?? [] };
  }
  const done = await applyChanges(os, plan);
  if (run.items?.length) await removeOwn(os, run.items);
  return done;
}

// Newest first inside the group. A run that fails stays on the list with the ones before it.
export async function undoGroup(os: Os, group: Group, deps: UndoDeps = {}): Promise<{ errors: string[]; notes: string[]; undone: number }> {
  const { home } = resolvePaths(os);
  const notes: string[] = [];
  let undone = 0;
  for (const run of [...group.runs].reverse()) {
    const r = await undoRun(os, run, deps);
    notes.push(...r.notes);
    if (r.errors.length) return { errors: r.errors, notes, undone };
    await removeRuns(home, [run]);
    undone++;
  }
  return { errors: [], notes, undone };
}
