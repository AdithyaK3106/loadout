# Loadout guide

Every feature, with examples. Lines starting with `$` are typed in a terminal; the others are typed in Claude Code.

## 1. The idea

Installing many skills, agents and MCP servers makes every Claude Code message carry all their descriptions. Loadout keeps them dormant in its library, switches on only what a task needs, and removes it again when the session ends. If loadout breaks, your prompt still goes through.

## 2. Install, update, remove

```sh
# Linux and macOS
$ curl -fsSL https://github.com/AdithyaK3106/loadout/releases/latest/download/install.sh | sh
```

```powershell
# Windows
irm https://github.com/AdithyaK3106/loadout/releases/latest/download/install.ps1 -OutFile install.ps1
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

Install ends with the picker (section 3). Then:

```sh
$ loadout library sync      # download the ticked catalog items (pinned versions, checked by hash)
$ loadout registry build
$ loadout doctor            # every line should say ok
```

Restart Claude Code sessions afterwards.

| Task | Command |
|---|---|
| See what install would change | `$ loadout install --dry-run` |
| Install without the picker | `$ loadout install --no-add` |
| Pre-approve loadout's own tools | `$ loadout install --allow-tools` |
| Check for a new release | `$ loadout self-update --check` |
| Update | `$ loadout self-update` |
| Go back to the previous version | `$ loadout self-update --rollback` |
| Remove loadout, keep its data | `$ loadout uninstall` |
| Remove everything | `$ loadout uninstall --remove-data --yes` |

Uninstall also undoes everything `loadout add` moved.

## 3. Choose what loadout manages: `loadout add`

```
$ loadout add

space tick · → open · a all · enter confirm · q quit
Your plugins
> [x] frontend-design  1 skill
  [ ] sales  36 skills, off
  [ ] some-plugin  4 skills  ! loses: hooks
claude.ai skills
  [ ] pptx  1 skill
Your skills
  [x] my-notes  user
  [x] api-style  this project
Loadout catalog
  [x] obra/superpowers/test-driven-development  piece
  [ ] oraios/serena  mcp  ! downloads and runs a server
```

| Key | Does |
|---|---|
| ↑ ↓ (or `k` `j`) | move |
| space | tick or untick |
| → / ← | open a plugin to pick single skills / close it |
| `a` | tick every row that has no warning |
| enter | show a summary, then `y` applies it |
| `q` or Ctrl-C | change nothing |

What the marks mean:

- `[x]` loadout will manage it. `[-]` only some of that plugin's skills.
- `off`: you had it switched off. Ticking it makes it available through loadout.
- `! loses: ...`: switching the plugin off also removes those connectors, commands, agents or hooks.

Rules worth knowing:

- Loadout **copies** a skill and switches the original off in your settings. It never moves or deletes your files.
- A project skill is switched off only in `.claude/settings.local.json` (teammates are unaffected) and is used only in that project.
- Unticking one skill of a plugin still switches the whole plugin off, so that skill is available nowhere.
- Running it again shows what loadout manages. Unticking undoes it.
- Before changing anything it saves your settings under the data folder, in `backups/`.
- After the first move, routing becomes `auto` unless you had set it yourself (section 4).
- When something new appears, your next session says so once and suggests `loadout add`.

Without a terminal picker:

```sh
$ loadout add --list                  # JSON of every row; changes nothing
$ loadout add my-notes --yes          # adopt one thing by name
$ loadout add some-plugin --yes --force   # needed when something would be lost
```

## 4. Routing: which prompts loadout handles

Two modes:

- `raw`: only prompts that ask for it are routed.
- `auto`: every task prompt is routed. Short follow-ups such as "thanks" are skipped.

```sh
$ loadout config set routing.default auto
$ loadout config set routing.default raw
```

```
/load add a pytest test for slugify in utils.py
add a pytest test for slugify +route
!raw what does this regex mean?
```

`/load` and `+route` route one prompt in `raw` mode. `!raw` skips loadout for one prompt in `auto` mode.

What happens on a routed prompt: a small, cheap model (the "scout") picks add-ons from a short index; loadout links the chosen skills and agents and switches on modes; Claude is told what is active.

## 5. Overrides inside a prompt

Put them at the start or end of the prompt, or on their own line.

| Type | Effect | Example |
|---|---|---|
| `+name` | force an add-on (id or short name) | `fix the login bug +systematic-debugging` |
| `-name` | leave one out | `refactor utils.py -caveman` |
| `+split` | run the work as separate phases | `build the export feature +split` |
| `+fast` | run two neighbouring test, bug-hunt or research phases together | `harden the parser +split +fast` |
| `+quick` | run with no extra process steps | `rename this module +quick` |
| `+standard` | the default run profile | `add pagination +standard` |
| `+strict` | test-first for code and fixes; implies `+split` | `change how passwords are hashed +strict` |
| `+spec` | currently the same as standard; implies `+split` | `add an API endpoint +spec` |
| `+model:kind=model` | choose the model for a phase kind (`opus`, `sonnet`, `haiku`) | `write the docs +model:report=haiku` |

## 6. Runs: bigger jobs in phases

A job with two or more sizeable phases becomes a **run**. Phase kinds: architecture, code, tests, bug hunt, fix, report, research, mechanical, task. Each runs as its own subagent on a model that suits it. Small jobs stay in one thread because splitting would cost more than it saves.

- **Checkpoint:** a big run stops after the design phase and shows the plan. Answer in plain words: approve, drop a phase, or cancel.
- **Fix loop:** failing tests or bug-hunt findings add a fix phase and a re-check, at most 3 rounds.
- **Risky work** (auth, payments, migrations, deletion, security) switches to strict automatically.
- **Guards:** each phase may write only where its kind should; strict runs refuse source edits until a test has failed.
- **Pause and resume:** ask Claude to pause or resume the run.
- **Reports:** every run ends with `.loadout/runs/<id>/summary.md`, including a "Check these" list.

```
/load add CSV export to the inventory tool with tests and a short design note +split
```

Settings for runs:

```sh
$ loadout config set checkpoint.mode auto_approve   # ask (default) | auto_approve | stop
$ loadout config set parallel.default allow         # deny (default)
$ loadout config set fix_loop.max_rounds 2
$ loadout config set models.code.model opus
$ loadout config set gates.semantic false           # skip the small model's check of each handoff
$ loadout config set headless.checkpoint auto_approve   # unattended `claude -p` runs
```

## 7. Slash commands inside Claude Code

| Command | Does |
|---|---|
| `/load <task>` | route this prompt |
| `/loadout-status` | what is active now |
| `/loadout-why` | what was picked, what was dropped, and why |
| `/loadout-doctor` | health check |
| `/loadout-off`, `/loadout-on` | stop or resume routing in this project |
| `/loadout-pin <id>` | always include an add-on in this project |

## 8. Controls from the terminal

```sh
$ loadout off                       # everywhere; add --project for this folder only
$ loadout on
$ loadout pin ponytail --project    # always include; unpin to stop
$ loadout trust plugin/sales-knowledge-work-plugins/call-prep
$ loadout untrust <id>
```

Add-ons you adopt are already trusted.

## 9. The catalog and the library

```sh
$ loadout registry list                 # every add-on loadout knows
$ loadout registry list --type mcp      # skill, agent, mode, mcp, piece
$ loadout registry validate
$ loadout registry build                # after the library changes
$ loadout library sync                  # download ticked items
$ loadout library verify                # check files against the lock
$ loadout library export lib.tar.zst    # move to a machine without internet
$ loadout library import lib.tar.zst
```

Your own items can be added as YAML files in the data folder under `registry/user-items/`.

## 10. MCP servers through loadout

Catalog servers (Serena for code lookup, Context7 for library docs, a per-project memory) are started only when a task needs them, and Claude reaches them through loadout, so their tool lists do not load into every message. They are off until you tick them in `loadout add` on a fresh install. Servers that can change things ask you before the first write.

```
/load find every caller of hookPrompt and remember the answer
```

They need `uvx` (Serena) or `npx` (Context7, memory).

For servers that need a key:

```sh
$ loadout secrets set EXAMPLE_TOKEN        # type or pipe the value; never on the command line
$ loadout secrets list
$ loadout secrets get EXAMPLE_TOKEN        # says only whether it is set; --reveal prints it
$ loadout secrets rm EXAMPLE_TOKEN
$ loadout secrets backend                  # where secrets are stored
```

## 11. Skill cards

A card is a short version of a skill that was tested side by side against the full one and did at least as well. Loadout uses the card instead, which costs fewer tokens. Some cards ship with the catalog.

```sh
$ loadout cards list
$ loadout cards make <id>          # costs tokens
$ loadout cards make --all
```

## 12. Seeing what happens

```sh
$ loadout stats --days 7           # routed and skipped prompts, misses, guard blocks, add-on use
$ loadout stats --json
$ loadout doctor --json
$ loadout gc --dry-run             # leftover links from crashed sessions
$ loadout support-bundle           # redacted diagnostics for a bug report
$ loadout version
```

Status line:

```sh
$ loadout install --statusline     # wraps your current status line; uninstall restores it
```

## 13. Config file

`config.yaml` in the data folder (`~/.local/share/loadout` on Linux).

```sh
$ loadout config list
$ loadout config get routing.default
$ loadout config unset routing.default
$ loadout config validate
```

A misspelled key is an error, not silently ignored.

## 14. Older plugin commands

`loadout add` replaces these; they stay for scripts.

```sh
$ loadout plugins list
$ loadout plugins migrate <name@marketplace> --yes
$ loadout plugins restore <name@marketplace>
```

## 15. Limits to know

- Beta. Commands and formats may change.
- Real Claude Code runs have been on Linux only; macOS and Windows are tested by automated tests.
- Small tasks can cost more with loadout than without (about 1.22 times in the benchmark); the saving appears on work large enough to split.
- MCP servers that need OAuth are not supported.

More help: [Troubleshooting](TROUBLESHOOTING.md), [Security](SECURITY.md), [FAQ](FAQ.md).
