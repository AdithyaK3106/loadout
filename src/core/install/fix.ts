import type { Check } from "./doctor";

// What `doctor --fix` repairs by itself: loadout's own files and hooks. Everything else (a user's plugins, skills, Claude
// Code itself) stays a line the user reads. Order matters: install writes the registry that the build and sync read.
export type Repair = "install" | "install antigravity" | "registry build" | "library sync" | "chmod";
const ORDER: Repair[] = ["install", "install antigravity", "library sync", "registry build", "chmod"]; // the lock records the library, so sync comes first

export function repairs(checks: Check[]): { todo: Repair[]; manual: Check[] } {
  const todo = new Set<Repair>();
  const manual: Check[] = [];
  for (const c of checks) {
    if (c.status === "ok") continue;
    const fix = c.fix ?? "";
    const r: Repair | undefined = /^run: loadout install --agent antigravity$/.test(fix) ? "install antigravity" : /^run: loadout install( \(|$)/.test(fix) ? "install" : /^run: loadout registry build$/.test(fix) ? "registry build" : /^run: loadout library sync$/.test(fix) ? "library sync" : /^run: chmod go-w /.test(fix) ? "chmod" : undefined;
    if (r) todo.add(r);
    else manual.push(c);
  }
  return { todo: ORDER.filter((r) => todo.has(r)), manual };
}
