# loadout

**Install every add-on. Pay for only the ones a task needs.**

Loadout picks the right Claude Code add-ons for each prompt and switches them on for you: skills, subagents, MCP servers and modes. Instead of dozens of skill descriptions sitting in every session, loadout keeps them dormant in a library, links only what the task needs, and removes it when the session ends.

**Status: v0.3.0 beta.** Works with Claude Code today. It works end to end on Linux; macOS and Windows are tested by CI only, not yet by hand. Read "Known limits" before you rely on it.

## Quick start

```sh
curl -fsSL https://github.com/AdithyaK3106/loadout/releases/latest/download/install.sh | sh
```

Restart Claude Code, then say **set up loadout**. Everything else is in **[docs/GUIDE.md](docs/GUIDE.md)** (one page).

- **No commands to learn:** your AI sets it up, changes it, updates and repairs it.
- **Reversible:** originals are switched off through settings, never moved or deleted, and `loadout uninstall` restores them.
- **Fails open:** if loadout breaks, your prompt still goes through.

## How it works

1. Each prompt gets one added line; for coding work Claude asks loadout to route it. Questions and small talk are left alone.
2. For a task, Claude runs a small **scout** (a Haiku subagent) that picks add-ons from a compact index of the registry.
3. The **gateway** (a local MCP server) checks the plan, links the chosen skills into `~/.claude/skills`, copies agents, switches on modes, and tells Claude what is active, in one short message.
4. Bigger jobs (two or more phases) become a **run**: phases are launched one at a time as subagents on the model that suits each kind of work, with a checkpoint after the design phase of a big run and a fix loop for failing tests and bug-hunt findings.
5. When the session ends, everything loadout linked is removed again.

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

The installer checks the binary's SHA-256, puts `loadout` on your PATH and runs `loadout install` (`--no-modify-path` / `-NoModifyPath` and `--no-setup` / `-NoSetup` skip those steps). It asks nothing. It changes these things, all recorded in a manifest (Claude Code's config folder is `~/.claude`, or `$CLAUDE_CONFIG_DIR`; `loadout uninstall` reverses the manifest, keeps any file you edited since, and switches plugins you migrated back on):

- adds hooks to `settings.json` (a backup is kept),
- registers the `loadout` MCP server with Claude Code,
- writes 10 agent files: `loadout-scout` plus one `lo-phase-*` agent per phase kind,
- writes four `/loadout-*` commands (`status`, `why`, `on`, `off`) and the `loadout-setup` skill into `<config>/skills`,
- copies the registry into loadout's data folder and fetches the add-on content (pinned to exact upstream commits and hashes).

From source: `bun install --frozen-lockfile`, then `bun run src/cli/main.ts install` (needs [Bun](https://bun.sh) 1.4).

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

- Guide: [docs/GUIDE.md](docs/GUIDE.md)
- Developer reference, troubleshooting and FAQ: [docs/DEVELOPER.md](docs/DEVELOPER.md)
- Security model: [docs/SECURITY.md](docs/SECURITY.md)
- Contributing: [CONTRIBUTING.md](CONTRIBUTING.md)
- Releasing: [docs/RELEASING.md](docs/RELEASING.md)
- Design: [docs/PRD.md](docs/PRD.md), [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md); build log: [docs/SCORECARD.md](docs/SCORECARD.md)
- How it was built, GSD vs Superpowers: [docs/EXPERIMENT.md](docs/EXPERIMENT.md)
