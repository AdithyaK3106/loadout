// The user-only slash commands (§8.9). `disable-model-invocation: true` keeps them out of Claude's context.
export interface CommandSkill { name: string; text: string }

export function commandSkills(cmd: string): CommandSkill[] {
  const skill = (name: string, description: string, allowed: string | undefined, body: string) => ({
    name,
    text: `---\nname: ${name}\ndescription: ${description}\ndisable-model-invocation: true\n${allowed ? `allowed-tools: ${allowed}\n` : ""}---\n${body}\n`,
  });
  return [
    skill("loadout-status", "Show what loadout has active in this session.", "mcp__loadout__loadout_status", "Call mcp__loadout__loadout_status with {\"verbose\": true} and show the result to the user as it is."),
    skill("loadout-why", "Explain why loadout picked the current add-ons.", "mcp__loadout__loadout_why", "Call mcp__loadout__loadout_why (no arguments) and show the explanation_markdown to the user as it is."),
    // No allowed-tools on the last two: Claude Code asks before running a command line that holds a path (V3).
    skill("loadout-off", "Turn loadout routing off for this project.", undefined, `Run this command with the Bash tool: ${cmd} off --project\nThen tell the user routing is off here and \`/loadout-on\` turns it back on.`),
    skill("loadout-on", "Turn loadout routing back on for this project.", undefined, `Run this command with the Bash tool: ${cmd} on --project\nThen tell the user routing is on again.`),
  ];
}
