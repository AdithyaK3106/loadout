import { readFile, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { LoadoutError } from "../../platform/errors";
import type { Finding, PhaseState } from "./store";

const SEVERITIES = new Set(["low", "medium", "high", "critical"]);

export const inside = (root: string, p: string) => {
  const r = relative(root, p);
  return r !== ".." && !r.startsWith(`..${sep}`) && !isAbsolute(r);
};

// LO-203: a handoff path must stay inside the project, symlinks included.
export async function handoffPath(project: string, given: string): Promise<string> {
  const abs = resolve(project, given);
  const root = await realpath(project).catch(() => resolve(project));
  const lexical = resolve(root, relative(resolve(project), abs));
  // A missing file: its folder's real path still shows a link that leads out.
  const real = await realpath(abs).catch(async () => resolve(await realpath(dirname(abs)).catch(() => dirname(lexical)), basename(abs)));
  if (!inside(resolve(project), abs) || !inside(root, real)) throw new LoadoutError("LO-203", "handoff path leaves the project", { path: given.slice(0, 200) });
  return abs;
}

// §7.5 fixed gate: returns what is missing (empty = pass).
export async function fixedGate(project: string, p: PhaseState, r: { status: string; handoff_path?: string; findings?: Finding[] }): Promise<string[]> {
  const missing: string[] = [];
  if (r.status !== "success") return [`status is ${r.status}, not success`];
  if (p.kind === "research") return []; // conclusions travel in the summary; there is no schema to hold them to
  if (p.read_only) {
    if (!Array.isArray(r.findings)) return ["findings (an empty list must be explicit)"];
    r.findings.forEach((f, i) => {
      if (!SEVERITIES.has(f?.severity) || !f?.file || !f?.repro) missing.push(`finding ${i + 1}: severity (low|medium|high|critical), file and repro are required`);
    });
    return missing;
  }
  if (p.handoff.required_sections.length === 0) return [];
  let text: string;
  try {
    const path = await handoffPath(project, r.handoff_path ?? p.handoff.path);
    if (resolve(project, r.handoff_path ?? p.handoff.path) !== resolve(project, p.handoff.path)) return [`handoff file must be ${p.handoff.path}`];
    text = await readFile(path, "utf8");
  } catch (e) {
    if (e instanceof LoadoutError) throw e;
    return [`handoff file ${p.handoff.path}`];
  }
  for (const s of p.handoff.required_sections) if (!new RegExp(`^${s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`, "m").test(text)) missing.push(`section "${s}" in ${p.handoff.path}`);
  return missing;
}
