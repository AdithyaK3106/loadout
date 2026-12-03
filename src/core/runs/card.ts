import type { Run } from "./store";
import { linkName } from "../activators/skills";

const one = (s: string, n: number) => s.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, n);
const label = (k: string) => k.charAt(0).toUpperCase() + k.slice(1);

// PRD §8.3. Only registry names, the gateway's own words and the scout's cleaned goal appear.
export function checkpointCard(run: Run, writeServers: string[] = [], cost?: string): string {
  const lines = [`LOADOUT PLAN · run ${run.run_id} · "${one(run.title ?? run.phases[0]?.goal ?? "", 60)}"`];
  run.phases.forEach((p) => {
    const done = p.status === "done" ? `✔ done → ${p.handoff.path}` : "";
    const items = p.skills.map(linkName).join(", ");
    lines.push(`${p.key} ${label(p.kind).padEnd(12)} ${p.runs_in} · ${p.model.padEnd(7)} ${done || [items, p.read_only ? "read-only" : ""].filter(Boolean).join("  ")}`.trimEnd());
  });
  if (run.profile) lines.push(`Profile: ${run.profile}${run.profile_reason && run.profile_reason !== "default" ? ` (${run.profile_reason})` : ""}`);
  if (writeServers.length) lines.push(`Write access: ${writeServers.join(", ")} (approving the plan lets them change things)`);
  const groups = [...new Set(run.phases.flatMap((p) => p.parallel_group ?? []))].map((g) => run.phases.filter((p) => p.parallel_group === g).map((p) => p.key)).filter((k) => k.length > 1);
  lines.push(groups.length ? `Parallel: ${groups.map((k) => k.join(" and ")).join("; ")}. Everything else runs one after another.` : "Phases run one after another.");
  if (cost) lines.push(cost);
  return lines.join("\n");
}

export const QUESTION = { text: "Approve this plan?", options: ["Approve", "Drop phases", "Cancel"] };
