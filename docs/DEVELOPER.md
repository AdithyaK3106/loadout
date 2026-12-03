# Loadout developer reference

For developers and for AI tools working with loadout. People start with [GUIDE.md](GUIDE.md).

## Commands

| Group | Commands |
|---|---|
| Visible | `loadout install`, `loadout uninstall`, plain `loadout` |
| AI entry point | `loadout ai <verb>` |
| Plumbing | `gateway`, `gc [--dry-run]`, `on` / `off [--project]`, `version`, `hook`, `statusline [--wrap "<command>"]` |
| Dev-only | `status [--dev]` (`--dev`: the `LOADOUT_DEV=1` numbers), `doctor [--json] [--uninstalled]`, `stats [--days N] [--json]`, `support-bundle [--out <file>]`, `cards list` / `make`, `registry build` / `validate` / `list`, `library sync` / `verify` / `export` / `import`, `plugins list` / `migrate` / `restore`, `secrets set` / `get` / `rm` / `list` / `backend` |

`loadout install` takes `--dry-run`, `--allow-tools`, `--statusline` and `--agent antigravity`. It records every change in a manifest: hooks in `settings.json` (a backup is kept), the `loadout` MCP server, the agent files, the slash commands, and the registry in the data folder.

`loadout uninstall` needs `--keep-data` or `--purge` (a terminal asks). `--purge` with add-ons of your own also needs `--own export|delete|keep` (`--export-to <folder>`). Run by an AI it first prints a plan and a `--plan-token`.

## `loadout ai`

Every verb prints one JSON object, `{"ok":true,"verb":...,"data":...}` or `{"ok":false,"verb":...,"error":{"code","message","hint"}}`. None prompts or reads stdin. The setup questions are in [SETUP-FOR-AI.md](SETUP-FOR-AI.md).

| Verb | Use |
|---|---|
| `status` | install state, settings, what is on, spend, what needs the user |
| `catalog` | every add-on and whether it is on |
| `models [--host antigravity]` | model choices |
| `add [--on <key>...] [--off <key>...] [--yes] [--group <id>]` | switch add-ons on or off; without `--yes` it only shows the plan |
| `add --from <folder or owner/repo> [--yes --review-token <t>]` | add your own; a repository is reviewed first |
| `set <key> <value> [--group <id>]` | `scout_model`, `worker_model`, `big_jobs` (ask, always), `spend_cap`, `ignore_spend_cap`, `update_notice`, `stack`, `companions` |
| `undo [--list] [--id <id or group>]` | reverse the last change, or one |
| `fix [--yes --plan-token <t>] [--only <id>] [--snooze <id>]` | plan repairs, then apply them |
| `update [--yes --plan-token <t>]` | plan an update, then apply it |

A copied skill replaces its original, which is switched off in settings and never moved or deleted. Switching a plugin off also removes its connectors, commands and hooks; its row has a `warn` text saying so.

## Overrides in a prompt

`!raw` (skip loadout once), `+route`, `+<id>` / `-<id>`, `+split`, `+fast`, `+quick`, `+standard`, `+strict`, `+spec`, `+model:<phase kind>=<model>`.

## Files

| System | Data folder |
|---|---|
| Linux | `~/.local/share/loadout` (or `$XDG_DATA_HOME/loadout`) |
| macOS | `~/Library/Application Support/loadout` |
| Windows | `%LOCALAPPDATA%\loadout` |

`LOADOUT_HOME` overrides all of them. `config.yaml` there holds the settings; keys not covered by `ai set` (`routing.default` coding|auto|raw, `fix_loop.*`, `models.<phase>.*`, `parallel.default`, `gates.semantic`, `headless.*`) are edited by hand. A misspelled key is an error. Events are in `events/<date>/<session>.jsonl`; prompts are never stored, only hashes and counts. Logs, events and `config.yaml` stay on your machine; there is no telemetry ([SECURITY.md](SECURITY.md) lists every network call).

## Your own MCP server over HTTP

Streamable HTTP with a token in a header (not OAuth). Put a file like this in `<data folder>/registry/user-items/`, store the token with `loadout secrets set EXAMPLE_TOKEN` (value on stdin), then run `loadout registry build`.

```yaml
id: me/example
type: mcp
name: Example
summary: What its tools do, in one line.
aliases: [example]
tags: [example]
stacks: [any]
phases: [code]
triggers: [example]
trust: vetted
tier: dormant
activation:
  mcp:
    transport: http
    url: https://example.com/mcp
    headers: { Authorization: "Bearer ${EXAMPLE_TOKEN}" }
    secrets: [EXAMPLE_TOKEN]
    risk: write      # loadout asks before the first call that changes something
```

## Antigravity (`agy`), experimental

Tried with `agy` 1.5.21 on Linux only. `loadout install --agent antigravity` writes one folder, `~/.gemini/config/plugins/loadout`; `loadout uninstall --agent antigravity` removes it. Only prompts that start with `/load` (shown as `/loadout:load`) are routed. A scout run on Gemini 4 Hydrogen picks the add-ons and counts against your quota. MCP writes ask first. There are no multi-phase runs, and no way yet to pick add-ons for `agy` separately.

## Troubleshooting

Ask your AI to "fix loadout", or start with `loadout doctor`: each line says how to fix what it found.

| Symptom | Likely cause | What to do |
|---|---|---|
| Status line says `lo ⚠ offline` | The gateway is not running in this session | `/mcp` in Claude Code and reconnect `loadout`; if it is missing, `loadout install` |
| "MCP server 'loadout' not connected" | Registration missing or pointing at an old binary | `loadout install`, then restart Claude Code. With a custom `CLAUDE_CONFIG_DIR`, export it first |
| Nothing is routed | Routing is off, or the prompt looked like a follow-up | `/loadout-on`, or add `+route` |
| A skill is "not found" right after activation | Claude Code loads new skill folders a moment later | Read the `SKILL.md` path loadout gave; it works on the next message |
| An add-on is never offered | Content missing, or it needs setup | `loadout library sync`, `loadout registry build`; `/loadout-why` lists what was dropped and why |
| "content does not match the lock" | A library file changed after the registry was built | `loadout library verify`; if the edit was yours, `loadout registry build` |
| A model is not available | Your account has no access | Loadout marks it unavailable for 7 days and uses the next one down |
| A run is stuck in a phase | The subagent never reported | `loadout_next` offers it again after 10 minutes, or ask Claude to pause the run |
| Leftovers in `~/.claude/skills` or `agents` | A session ended without cleanup | `loadout gc` |

Reporting a problem: `loadout support-bundle` writes a redacted `loadout-support-<date>.tar.gz`. Nothing is sent; look through it, then attach it to your issue.

## Questions

**Does loadout touch every prompt?** It adds one line to each prompt, and the model asks loadout to route coding work. `!raw` skips one prompt.

**Will it cost more?** On small tasks, usually yes. It is meant for work big enough to split into phases. `ai set spend_cap` caps loadout's own models; `loadout stats` shows what ran.

**Update or go back?** Ask your AI to update loadout, or to undo the update. Restart Claude Code sessions afterwards.

**Remove it?** `loadout uninstall`.

**Which Claude Code versions?** 2.1.323 or newer; `doctor` fails on older ones. Newer versions are not blocked, and loadout fails open if one of them changes something it relies on.

**Which loadout versions get fixes?** Only the latest release.

## Known limits

- Beta: commands, config and the registry format may change.
- Real Claude Code runs have been on Linux only; macOS and Windows are tested by CI.
- Small tasks can cost more with loadout than without (about 1.22 times in the benchmark).
- MCP servers that need OAuth are not supported.
- Only tests, bug-hunt and research phases run in parallel, two at a time.
