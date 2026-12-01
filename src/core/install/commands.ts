// The user-only slash commands (§8.9). `disable-model-invocation: true` keeps them out of Claude's context.
export interface CommandSkill { name: string; text: string }

export function commandSkills(cmd: string): CommandSkill[] {
  const skill = (name: string, description: string, allowed: string | undefined, body: string) => ({
    name,
    text: `---\nname: ${name}\ndescription: ${description}\ndisable-model-invocation: true\n${allowed ? `allowed-tools: ${allowed}\n` : ""}---\n${body}\n`,
  });
  return [
    // DOGFOOD #57: with routing.default raw (the default), only a prompt sent with /load is routed. The hook sees "/load <task>".
    skill("load", "Route this prompt through loadout: it picks and switches on the add-ons the task needs.", undefined, "Do this task. If a [loadout] instruction is in your context, follow it first.\n\n$ARGUMENTS"),
    skill("loadout-status", "Show what loadout has active in this session.", "mcp__loadout__loadout_status", "Call mcp__loadout__loadout_status with {\"verbose\": true} and show the result to the user as it is."),
    skill("loadout-why", "Explain why loadout picked the current add-ons.", "mcp__loadout__loadout_why", "Call mcp__loadout__loadout_why (no arguments) and show the explanation_markdown to the user as it is."),
    // No allowed-tools: Claude Code asks before running the command, which is right for a command line that holds a path (V3).
    skill("loadout-doctor", "Check the loadout installation.", undefined, `Run this command with the Bash tool: ${cmd} doctor --json\nThen summarize the result for the user: first anything that failed, then warnings, then a one-line "all else ok". Do not change anything.`),
    skill("loadout-off", "Turn loadout routing off for this project.", undefined, `Run this command with the Bash tool: ${cmd} off --project\nThen tell the user routing is off here and \`/loadout-on\` turns it back on.`),
    skill("loadout-on", "Turn loadout routing back on for this project.", undefined, `Run this command with the Bash tool: ${cmd} on --project\nThen tell the user routing is on again.`),
    skill("loadout-pin", "Always include an add-on in this project's plans.", undefined, `The user gave an add-on id after the command. Only if it matches ^[A-Za-z0-9][A-Za-z0-9._/-]*$ (letters, digits, dot, dash, slash), run this command with the Bash tool, replacing ID with it: ${cmd} pin 'ID' --project\nIf no id was given, or it has any other character, ask for a valid one instead. Then confirm the result.`),
  ];
}
