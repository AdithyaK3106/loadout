# Troubleshooting

Start with `loadout doctor`. It checks the Claude Code version, hooks, the MCP registration, the scout agent, the registry and its lock, the library, and leftover links, and says how to fix each.

| Symptom | Likely cause | What to do |
|---|---|---|
| Status line says `lo ⚠ offline` | The gateway is not running in this session | In Claude Code run `/mcp` and reconnect `loadout`. If it is missing, run `loadout install` |
| Hooks print "MCP server 'loadout' not connected" | The MCP registration is missing or points at an old binary | `loadout install` again, then restart Claude Code. If you use a custom `CLAUDE_CONFIG_DIR`, export it before running `loadout install` |
| Nothing is ever routed | Routing is off, or the prompt looked like a follow-up | `loadout on`, or add `+route` to the prompt. `/loadout-status` shows the state |
| A skill is "not found" right after it was activated | Claude Code loads new skill folders a moment later | Read the `SKILL.md` path loadout gave. It usually works on the next message |
| An add-on is never offered | Its content is not in the library, or it needs setup | `loadout library sync`, then `loadout registry build`. `/loadout-why` lists what was dropped and why ("setup needed" names the missing tool or secret) |
| "content does not match the lock" | A library file changed after the registry was built | `loadout library verify`; if you edited it on purpose run `loadout registry build` |
| A community add-on does not activate | It is not trusted yet | `loadout trust <id>` |
| A run says a model is not available | Your account or provider has no access to it | Loadout marks it unavailable for 7 days and uses the next model down. You can set models in `loadout config` |
| A run is stuck in a phase | The subagent never reported | `loadout_next` offers it again after 10 minutes. Ask Claude to call `loadout_pause`, or send a prompt with `+route` to start fresh |
| `claude` not found, or the version is too old | Claude Code is missing or older than 2.1.323 | Install or update Claude Code, then `loadout install` |
| Wrong things left in `~/.claude/skills` or `~/.claude/agents` | A session ended without cleanup (a crash) | `loadout gc` removes links of dead sessions |

Logs and events live under the loadout data folder (see [FAQ](FAQ.md#where-does-loadout-keep-its-files), or `$LOADOUT_HOME`): `events/<date>/<session>.jsonl` (prompts are never stored, only hashes and counts). `loadout stats` summarizes them.

To remove everything: `loadout uninstall` (add `--remove-data --yes` to delete the data folder as well).

## Reporting a problem
Run `loadout support-bundle`. It writes `loadout-support-<date>.tar.gz` here with loadout's settings, recent events and `doctor` output, with tokens, passwords and your home folder name removed. Nothing is sent anywhere; look through it, then attach it to your issue.
