export const MAX_SUMMARY_CHARS = 1500;
const MAX_WARNINGS = 5;
const MAX_WARNING_CHARS = 120;
const LAST_LINE = "Now: do the task here.";
// e2e slice 1: with only "do the task" the model skipped a delivered skill in 1 of 3 sessions.
const BOTH_LINE = "Now: use the skill(s) and agent(s) above for this task.";
const AGENT_LINE = "Now: use the agent(s) above for this task.";
const SKILL_LINE = "Now: use the skill(s) above for this task.";

// SIMPLIFY §2: the one line added to every prompt, in the wording the reliability test used.
export const ROUTE_LINE = "[loadout] If this prompt asks you to change or act on code (write, fix, edit, run tests, refactor), call the loadout_route tool once before anything else. Otherwise never call it.";

export function routingInstruction(requestId: string): string {
  return `[loadout] New task. Before editing anything, run the loadout-scout agent with prompt "request_id=${requestId}" and run_in_background set to false (wait for it; do not poll or sleep).`;
}

export interface ActivationInput {
  planId: string;
  tier: string;
  skills: { name: string; path: string }[];
  agents?: { name: string }[];
  modes?: { id: string; text: string }[];
  mcp?: { id: string; name: string }[];
  lowConfidence: boolean;
  fallback: boolean;
  warnings: string[];
  run?: { id: string; flow: string; big?: { phase: string; file: string; sections: string[] } };
}

// Free text (reasons) is deliberately absent from the input type.
export function activationSummary(a: ActivationInput): string {
  const head = `[loadout] Plan ${a.planId} applied (${a.tier}${a.fallback ? ", keyword fallback" : ""}).`;
  const shortWarnings = a.warnings
    .slice(0, MAX_WARNINGS)
    .map((w) => `Note: ${w.length > MAX_WARNING_CHARS ? `${w.slice(0, MAX_WARNING_CHARS - 1)}…` : w}`);
  const dropped = a.warnings.length - shortWarnings.length;
  if (dropped > 0) shortWarnings.push(`Note: +${dropped} more warnings`);
  const agents = a.agents ?? [];
  const last = a.run?.big ? (a.run.big.phase ? `Now: do the ${a.run.big.phase} phase yourself, in this session, and write ${a.run.big.file} with the sections ${a.run.big.sections.map((x) => `"${x}"`).join(", ")}. Then call mcp__loadout__loadout_checkpoint with run_id "${a.run.id}".` : `Now: call mcp__loadout__loadout_checkpoint with run_id "${a.run.id}".`) : a.run ? `Now: call mcp__loadout__loadout_next with run_id "${a.run.id}" to launch the first phase.` : a.lowConfidence ? LAST_LINE : a.skills.length && agents.length ? BOTH_LINE : a.skills.length ? SKILL_LINE : agents.length ? AGENT_LINE : LAST_LINE;
  const agentLine = !a.lowConfidence && agents.length ? [`Agents (launch with the Agent tool, subagent_type = name): ${agents.map((g) => g.name).join(", ")}`] : [];
  const modeLines = !a.lowConfidence ? (a.modes ?? []).map((m) => `Modes on: ${m.id} — ${m.text}`) : [];
  const runLine = a.run ? [`Run ${a.run.id}: ${a.run.flow}. ${a.run.big ? "After approval the other phases run as subagents, one at a time." : "Phases run as subagents, one at a time; when one returns, loadout hands you the next launch (loadout_next if it does not)."}`] : [];
  const mcpLine = !a.lowConfidence && a.mcp?.length ? [`MCP servers (find tools with mcp__loadout__loadout_find, call with mcp__loadout__loadout_call): ${a.mcp.map((m) => m.id).join(", ")}`] : [];
  const tail = [...runLine, ...mcpLine, ...agentLine, ...modeLines, ...shortWarnings, last];
  const capped = (text: string) =>
    text.length <= MAX_SUMMARY_CHARS
      ? text
      : `${text.slice(0, MAX_SUMMARY_CHARS - last.length - 1)}\n${last}`;
  if (a.lowConfidence) {
    return capped([head, "No add-on clearly fits this task; continue normally.", ...tail].join("\n"));
  }
  if (!a.skills.length) return capped([head, ...tail].join("\n"));
  const skillLines = a.skills.map((s) => `  ${s.name} → ${s.path}`);
  const header = "Skills (invoke with the Skill tool, or Read the file if the skill isn't found):";
  const render = (shown: number) => {
    const more = skillLines.length - shown;
    const lines = [head, header, ...skillLines.slice(0, shown)];
    if (more > 0) lines.push(`  +${more} more (see mcp__loadout__loadout_status)`);
    return [...lines, ...tail].join("\n");
  };
  // Drop skill lines from the end until the text, including the "+N more" line, fits.
  let shown = skillLines.length;
  let text = render(shown);
  while (text.length > MAX_SUMMARY_CHARS && shown > 0) text = render(--shown);
  return capped(text);
}
