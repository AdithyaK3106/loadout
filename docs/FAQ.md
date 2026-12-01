# Questions

## Does loadout change every prompt?
No. By default only `/load <task>` is routed. `loadout config set routing.default auto` routes every task prompt.

## Does it send my data anywhere?
There is no telemetry. See [SECURITY.md](SECURITY.md) for every network call.

## Where does loadout keep its files?
| System | Data folder |
|---|---|
| Linux | `~/.local/share/loadout` (or `$XDG_DATA_HOME/loadout`) |
| macOS | `~/Library/Application Support/loadout` |
| Windows | `%LOCALAPPDATA%\loadout` |

`LOADOUT_HOME` overrides all of them.

## Will it cost more?
On small tasks, usually yes. It is meant for work big enough to split into phases. `loadout stats` shows what ran.

## How do I update or go back?
`loadout self-update`, and `loadout self-update --rollback`. Restart Claude Code sessions afterwards.

## How do I remove it?
`loadout uninstall` reverses every change. `--remove-data --yes` deletes the data folder too.

## Which Claude Code versions are supported?
- **Minimum:** 2.1.323. `loadout doctor` fails on anything older.
- **Tested:** CI's live checks use 2.1.323; real runs up to 2.1.332 on Linux.
- **Newer versions** are expected to work and are not blocked. Loadout relies on hook and MCP behaviour that Claude Code does not promise to keep; if something breaks after an update, loadout fails open (your prompt still goes through). Run `loadout doctor`, then report it with `loadout support-bundle`.

## Which loadout versions get fixes?
Only the latest release.

## Can it reach an MCP server on the web?
Yes, over streamable HTTP with a token in a header (not OAuth). Put a file like this in `<data folder>/registry/user-items/`, store the token with `loadout secrets set EXAMPLE_TOKEN`, then run `loadout registry build`.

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
