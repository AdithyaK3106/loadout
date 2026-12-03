import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { writeJsonAtomic } from "../platform/fsx";
import { type Os, realOs, resolvePaths } from "../platform/paths";
import { snoozed } from "./ai/fix";
import { type Check, doctor, hooksCheck } from "./install/doctor";
import { readManifest } from "./install/install";
import { repairs } from "./install/fix";

// SIMPLIFY §11: file reads only, 300 ms, one line, only what `loadout ai fix` can repair; a healthy session is silent.
const says = (c: Check): string =>
  c.name === "install manifest" ? "install record missing"
  : c.name === "hooks" ? (c.detail.startsWith("out of date") ? "hooks out of date" : "hooks missing")
  : c.name === "hook token" ? "hook token stale"
  : c.name === "scout agent" ? "scout agent missing"
  : c.name.startsWith("agent ") ? "phase agent missing"
  : c.name === "data folder" ? "data folder writable by others"
  : "add-on list out of date";

const line = (problems: string[]) => `[loadout] Broken: ${problems.join(", ")}. Ask the user in plain words whether to repair, then run: loadout ai fix. Ask once this session.`;

// For the gateway and the status line, which run even when the SessionStart hook is the thing that is missing.
export async function hookLine(os: Os = realOs()): Promise<string | undefined> {
  try {
    const { home, claude } = resolvePaths(os);
    if (!(await readManifest(home))) return undefined; // never installed: nothing to repair
    const c = await hooksCheck(home, claude);
    return c.status === "ok" ? undefined : line([says(c)]);
  } catch {
    return undefined;
  }
}

export async function startLine(os: Os = realOs(), o: { deadlineMs?: number; checks?: () => Promise<Check[]> } = {}): Promise<string | undefined> {
  const { home } = resolvePaths(os);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const late = new Promise<null>((r) => (timer = setTimeout(() => r(null), o.deadlineMs ?? 300)));
    const checks = await Promise.race([(o.checks ?? (() => doctor({ os, filesOnly: true })))(), late]);
    if (!checks) {
      await mkdir(join(home, "state"), { recursive: true });
      await writeJsonAtomic(join(home, "state", "start-check.json"), { state: "unchecked", at: new Date().toISOString() });
      return undefined;
    }
    const quiet = await snoozed(home);
    const bad = checks.filter((c) => c.status !== "ok" && repairs([c]).todo.some((r) => !quiet.has(r.replace(/ /g, "-"))));
    const problems = [...new Set(bad.map(says))].slice(0, 3);
    return problems.length ? line(problems) : undefined;
  } catch {
    return undefined; // the session must start whatever happens here
  } finally {
    clearTimeout(timer);
  }
}
