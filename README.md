# loadout

Loadout picks the right Claude Code add-ons for each prompt and switches them on for you: skills, subagents, MCP servers and modes. Instead of dozens of skill descriptions sitting in every session, loadout keeps them dormant in a library and links only what the task needs, then removes them when the session ends.

**Status: v0.2.1 beta.** It works end to end on Linux. macOS and Windows are tested by CI only, not yet by hand on real machines. Read "Known limits" before you rely on it.

## How it works

1. You type `/load <task>`. By default loadout leaves every other prompt alone (`loadout config set routing.default auto` routes every prompt that is a task, skipping "thanks" and short follow-ups).
2. For a task, Claude runs a small **scout** (a Haiku subagent) that picks add-ons from a compact index of the registry.
3. The **gateway** (a local MCP server) checks the plan, links the chosen skills into `~/.claude/skills`, copies agents, switches on modes, and tells Claude what is active, in one short message.
4. Bigger jobs (two or more phases) become a **run**: phases are launched one at a time as subagents on the model that suits each kind of work, with a checkpoint after the design phase of a big run and a fix loop for failing tests and bug-hunt findings.
5. When the session ends, everything loadout linked is removed again.

Everything fails open: if loadout breaks, your prompt still goes through.

## Install

You need Claude Code 2.1.323 or newer.

```sh
# Linux and macOS
curl -fsSL https://github.com/AdithyaK3106/loadout/releases/latest/download/install.sh | sh
```

```powershell
# Windows (PowerShell 5.1 or newer)
irm https://github.com/AdithyaK3106/loadout/releases/latest/download/install.ps1 -OutFile install.ps1
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

The installer checks the binary's SHA-256, puts `loadout` on your PATH and runs `loadout install` (`--no-modify-path` / `-NoModifyPath` and `--no-setup` / `-NoSetup` skip those steps). `loadout install` ends with the `loadout add` picker (`--no-add` skips it; with no terminal it changes nothing). `loadout install` changes these things, all recorded in a manifest (Claude Code's config folder is `~/.claude`, or `$CLAUDE_CONFIG_DIR`; `loadout uninstall` reverses the manifest, keeps any file you edited since, and switches plugins you migrated back on):

- adds hooks to `settings.json` (a backup is kept),
- registers the `loadout` MCP server with Claude Code,
- writes 10 agent files: `loadout-scout` plus one `lo-phase-*` agent per phase kind (code, tests, bug hunt, fix, report, research, mechanical, architecture, task),
- writes the `/load` command and six `/loadout-*` commands (`status`, `why`, `doctor`, `off`, `on`, `pin`) into `<config>/skills`,
- copies the registry into loadout's data folder (see [FAQ](docs/FAQ.md), or set `$LOADOUT_HOME`).

Then fetch the add-on content (pinned to exact upstream commits and hashes) and restart Claude Code:

```sh
loadout library sync
loadout registry build
loadout doctor
```

From source: `bun install --frozen-lockfile`, then `bun run src/cli/main.ts install` (needs [Bun](https://bun.sh) 1.4).

## Choosing what loadout manages

```sh
loadout add
```

A tick-box list: your plugins, claude.ai skills, your own skills (user and this project) and loadout's catalog. Space ticks, → opens a plugin to untick single skills, Enter shows a summary and `y` applies it. Run it again any time; unticking undoes.

- Loadout copies a skill and switches the original off in your settings. It never moves or deletes your files; project skills are switched off only in `.claude/settings.local.json`, so teammates are unaffected.
- Switching a plugin off also removes its connectors, commands and hooks. Such plugins say so and start unticked.
- Unticking one skill of a plugin still switches the whole plugin off, so that skill is not available anywhere.
- A project skill is used only in its own project. A name that exists in both your skills and the project starts unticked, because one setting hides both.
- Unticked catalog items are not used.
- After the first move, `routing.default` becomes `auto` (unless you set it), because a moved skill is only found when prompts are routed.
- Without a terminal: `loadout add --list`, or `loadout add <name>... --yes` (`--force` if something would be lost).

## Using it

Mostly you do nothing. Useful things to know:

| You type | Effect |
|---|---|
| `/load <task>` | Route this prompt through loadout (the default leaves other prompts alone) |
| `!raw` at the start or end, or on its own line outside code fences | Skip loadout for this prompt (with `routing.default auto`) |
| `+route` | Route even a short follow-up |
| `+ponytail`, `-caveman`, `+tdd` | Force or drop an add-on (id or alias) |
| `+split` | Run multi-phase work as a run of phase subagents even when it is small (otherwise it stays in one thread) |
| `+fast` | Run two neighbouring tests, bug hunt or research phases at once |
| `+strict`, `+quick`, `+standard`, `+spec` | Pick the profile for a run (`+strict` and `+spec` also imply `+split`) |
| `+model:code=opus` | Choose the model for a phase kind (implies `+split`) |
| `/loadout-status`, `/loadout-why`, `/loadout-doctor` | Show what is active, why, and the health check |
| `/loadout-off`, `/loadout-on`, `/loadout-pin <id>` | Turn routing off or on here, or always include an add-on |

Command line:

```
loadout add [--list] | add <name>... --yes [--force]
loadout install [--dry-run] [--allow-tools] [--statusline] [--no-add] | uninstall [--remove-data --yes]
loadout doctor [--json] | gc [--dry-run] | version
loadout off | on [--project]        loadout pin | unpin <id> [--project]
loadout trust | untrust <id>        (community add-ons need trust)
loadout config get|set|unset|list|validate     (config.yaml: routing.default raw|auto, models per phase kind, fix loop, checkpoint.mode ask|auto_approve|stop, parallel.default deny|allow, headless.checkpoint stop|auto_approve, headless.approve_write, gates.semantic)
loadout secrets set|get <KEY> [--reveal]|rm|list|backend   (values come from stdin, never the command line)
loadout plugins list | migrate <name@marketplace>... [--yes] [--force] | restore <name@marketplace>...
loadout registry build|validate|list [--type <type>]
loadout library sync [ids...] | verify | export <file> | import <file>
loadout cards list | make <id>... | make --all [--redo]   (short skill cards, tested side by side; make costs tokens)
loadout stats [--days N] [--json]
loadout self-update [--check] [--version vX.Y.Z] | --rollback
loadout support-bundle [--out <file>]   (redacted diagnostics for a bug report)
loadout statusline [--wrap "<your command>"]   (install with: loadout install --statusline)
```

## Known limits

- **Cost.** Loadout pays off only on work big enough to split into phases. In the benchmark (three runs per cell, Opus main model, Claude Code 2.1.332; `docs/DOGFOOD.md` #67–68, also in `docs/SCORECARD.md`) small tasks cost 1.22 times as much as doing them directly; one larger task cost 0.90 times as much (the latest single run in `evals/bench.json` was 0.87 times). That is one larger task and one model: treat it as a signal.
- Real Claude Code runs have been on Linux only. macOS and Windows are tested by CI only.
- Routing was last measured at precision 0.97 and recall 1.00 on 45 of 47 prompts the author wrote (the other 2 did not finish); expect lower numbers on your own work.
- MCP servers are proxied over stdio or streamable HTTP; OAuth servers are not.
- Parallel phases are limited: only two of tests, bug hunt and research at a time (`+fast`, two large phases, or `parallel: {default: allow}` in config.yaml). Worktree isolation is not built, so phases that write source run one at a time.
- Beta: commands, config and the registry format may change between releases.

## License

MIT, see [LICENSE](LICENSE). Add-ons in the registry keep their own licenses: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## More

- Every feature with examples: [docs/GUIDE.md](docs/GUIDE.md)
- Troubleshooting: [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md)
- Security model: [docs/SECURITY.md](docs/SECURITY.md)
- Questions and supported versions: [docs/FAQ.md](docs/FAQ.md)
- Contributing: [CONTRIBUTING.md](CONTRIBUTING.md)
- Releasing: [docs/RELEASING.md](docs/RELEASING.md)
- Design: [docs/PRD.md](docs/PRD.md), [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md); build log: [docs/SCORECARD.md](docs/SCORECARD.md)
- How it was built, GSD vs Superpowers: [docs/EXPERIMENT.md](docs/EXPERIMENT.md)
