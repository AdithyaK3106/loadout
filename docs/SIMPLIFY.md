# SIMPLIFY: making loadout work on its own (v0.3 spec)

Status: decided 2026-12-02. This is the output of the wayfinder map "Make loadout work on its own" (issue #5 in `AdithyaK3106/loadout-dev`; each decision below links to the ticket that holds the detail). Building it is a separate effort. Vocabulary is in `GLOSSARY.md`. Locked decisions D1 to D23 in `docs/PRD.md` still stand, except the routing default (section 2), which this effort reopened.

Principle: the user installs loadout, asks their AI to set it up, and then forgets it. Loadout routes coding prompts, switches add-ons on, stays quiet, watches its own health and its own spend. The user is the only user, so there is no backward-compatibility promise.

## 1. Scope

- Supported host: Claude Code. `agy` is experimental and opt-in (section 14). Other hosts later.
- Out of scope: other hosts, any public release or change to the public repo.

## 2. Routing

Routing is **on by default for coding prompts only** (change code, fix a bug, edit a file, run tests, refactor). This replaces "raw by default, `/load` opt-in".

1. A `UserPromptSubmit` hook appends one fixed line to every prompt. The main model decides whether the prompt is a coding prompt.
2. For a coding prompt the model makes one `loadout_route` call as its first tool call. That runs the scout and switches add-ons on.
3. For anything else the model never calls it. A skipped call is harmless.

Facts that shape the build ([hook and skill limits](https://github.com/AdithyaK3106/loadout-dev/issues/7), [reliability test](https://github.com/AdithyaK3106/loadout-dev/issues/8), [cost](https://github.com/AdithyaK3106/loadout-dev/issues/18)):

- A hook adds model-only context, capped at 10,000 characters, 30 s default timeout; on timeout the context is dropped and the prompt still goes through.
- Test result on Sonnet 5.5, 40 prompts: coding 17/17 called (always first tool), chat 0/13, ambiguous 1/10 (a correct call). Without the hook line, 2 of 13 non-coding prompts still triggered the tool, so the line improves precision as well as recall.
- The line does not break prompt caching and costs under 1% of input spend, so it is injected on **every** prompt. No once-per-session or after-a-routed-prompt logic.
- The live line is 409 characters (about 100 tokens). Shorten it to about the 179-character test wording: "[loadout] If this prompt asks you to change or act on code (write, fix, edit, run tests, refactor), call the loadout_route tool once before anything else. Otherwise never call it."
- Register `loadout_route` with `alwaysLoad: true` as insurance against ToolSearch deferral.
- The scout needs the prompt text, but the tool takes no argument in the test. The hook saves the prompt (with its `request_id`) to disk and the tool reads it. Build detail; the contract is that the scout sees the exact prompt.
- Unchecked: reliability in a real session with the full tool list and other add-ons, and on a weaker main model. Acceptance layer two covers the first (section 13).

## 3. Quiet by default

No per-prompt notices for real users. The status line is the always-visible signal: add-ons on, month-to-date spend, and the states "paused: spend cap" and "needs repair". `LOADOUT_DEV=1` turns on per-prompt notices, the full start-check report and stats (section 13).

## 4. Commands

Humans see three commands and four slash commands. Everything the AI does goes through one entry point.

| Surface | Items |
|---|---|
| Visible commands | `loadout install`, `loadout uninstall`, plain `loadout` (status plus the start-check result) |
| Slash commands | `/loadout-status`, `/loadout-why`, `/loadout-on`, `/loadout-off` |
| AI entry point | `loadout ai <verb> --json` (section 5) |
| Plumbing (callable, never in help) | `gateway`, `gc`, `on`, `off`, `version`, hook and statusline entry points |
| Dev-only (callable, never in help, not gated by `LOADOUT_DEV`) | `stats`, `support-bundle`, `cards`, `registry`, `library`, `plugins`, `doctor` (full report), `secrets`, `status [--dev]` (section 13) |

`loadout --help` lists only `install`, `uninstall` and plain `loadout`, plus one line pointing to the AI and the developer doc. Hidden commands never appear in help or in "unknown command" suggestions. The old slash commands `/load`, `/loadout-doctor` and `/loadout-pin` go with their replacements (routing is automatic; `doctor` is dev-only; `pin` is deleted). Confirm this when building; the tickets did not list slash commands individually.

### Migration table (the build checklist)

| Old command | Group | Replacement |
|---|---|---|
| `add` | deleted | `ai add` |
| `config` | deleted | `ai set` |
| `self-update` | deleted | `ai update` |
| `pin`, `unpin`, `trust`, `untrust` | deleted | the two trust tiers in `ai add` (section 6) |
| `setup` | deleted | the setup flow (section 7) |
| `gateway`, `gc`, `on`, `off`, `version`, hook and statusline entry points | plumbing | none |
| `stats`, `support-bundle`, `cards`, `registry`, `library`, `plugins`, `doctor`, `secrets`, `status` | dev-only | none |
| `install`, `uninstall`, plain `loadout` | visible | none |

A test fails if any registered command is missing from this table ([ticket](https://github.com/AdithyaK3106/loadout-dev/issues/20)). Old commands are removed in the same change that adds `loadout ai`; there is no hidden or deprecated stage.

Docs: `docs/GUIDE.md` shrinks to one short page (install, ask your AI to set it up, the four slash commands, uninstall). The plumbing and dev-only reference, the `loadout ai` verb reference, the long troubleshooting steps and the FAQ move into one detailed developer doc (AI tools read it too). `docs/FAQ.md` and `docs/TROUBLESHOOTING.md` are merged into it and deleted. Its outline is written during the build.

## 5. The `loadout ai` contract

Source: [verbs and JSON contract](https://github.com/AdithyaK3106/loadout-dev/issues/9).

**Envelope.** Every call prints exactly one JSON object on stdout. Success: `{ "ok": true, "verb": "...", "data": {...} }`. Failure: `{ "ok": false, "verb": "...", "error": { "code": "LO-...", "message": "plain sentence", "hint": "next step" } }`. Exit 0 ok, 1 real failure, 2 bad usage. `--json` is implied.

**Never prompts.** No terminal question, no stdin wait. A missing input fails at once with `error.code = "needs_input"` naming the input. The AI asks the user in chat and calls again.

**Verbs.** The ticket says "nine" but lists eight; these eight are the set.

| Verb | What it does |
|---|---|
| `catalog` | Rows with `key`, `name`, `kind` (skill, subagent, mcp, mode, technique, plugin), `source` (`vetted`, `yours`, `installed-plugin`), `on`, `one_line`, `warn`. Wraps today's `listChoices`. |
| `add --on <key>... --off <key>... --from <path-or-url>` | Plan first (no `--yes` changes nothing and returns a plan), `--yes` applies. One call is one history entry. |
| `models` | Model choices for the scout and worker on the current host. |
| `set <key> <value>` | Applies directly. Allowed keys: `scout_model`, `worker_model`, `big_jobs` (`ask` or `always`), `spend_cap` (number or `none`), `stack`. Unknown keys are rejected. |
| `status` | What is on, start-check result, spend, and `needs_user[]`: things the AI must ask the user about, each with an `id`, a plain sentence and the verb call that follows a yes. |
| `fix` | No `--yes` returns `plan.steps[]` (`id`, `check`, `says`, `undoable: true`) and a plan token; `--yes --plan-token <t>` applies all; `--only <id>...` applies chosen steps; `--snooze <id>` records a "no". A step that cannot be undone is not allowed in `fix`. |
| `undo` | Reverses the most recent history entry; `--list` shows entries; `--id` picks an older one. Applies directly. |
| `update` | No `--yes` returns `{current, latest, changes}`; `--yes` applies the signed self-update; `undo` reverses it. Fails with `source_run` when run from source. |

**Plan-then-apply** applies to `add`, `fix` and `update`. `set` and `undo` apply directly.

**One history.** `add`, `set`, `fix` and `update` each write one entry (today only `add` does). `add` and `set` take an optional `--group <id>`; entries sharing a group are one undo step and `undo --list` shows them as one row ("guided setup, 7 changes"). A call without `--group` is its own group.

**Idempotent.** A repeat returns `ok: true`, `changed: false` and writes no history entry. `status`, `catalog` and `models` never write.

**One implementation.** Each verb calls the same core code as today's `add`, `undo`, `doctor --fix`, `config set` and `self-update`, not subprocesses.

## 6. Trust

Two tiers.

- **Vetted.** A catalog entry pins an exact commit and content hash. `add` needs only `--yes`. A hash mismatch fails with `hash_mismatch` and the add-on is then treated as someone else's repository. Only the user adds vetted entries, by editing the catalog in the repo. The list ships inside the release; loadout never fetches a newer list during a task.
- **Reviewed each time.** Any repository not on the list, however popular. `add --from <repo-url>` without `--yes` returns a `review` block (files, what each does, scripts, tool permissions) and a one-time `review_token`. Applying needs `--yes --review-token <token>`. A local folder skips the token once the user has seen its contents.

Loadout never fetches add-ons by itself during a task.

**Consent lives in loadout.** Add-on installs, repairs and updates use plan-then-apply with a token and the user's explicit yes in chat, the same in every Claude Code permission mode. Loadout never relies on Claude's own permission prompts, since bypass mode has none. Loadout can enforce the token but cannot prove the AI really asked the user; this spec says so.

## 7. Setup

Source: [setup flow](https://github.com/AdithyaK3106/loadout-dev/issues/10), [subagents](https://github.com/AdithyaK3106/loadout-dev/issues/15).

The user runs the install command (no questions). Then they ask Claude or another AI to "set up loadout". A bundled `loadout-setup` skill and a pasteable `docs/SETUP-FOR-AI.md` page drive it.

**Flow.** The AI runs `loadout ai status`, asks the questions, and changes nothing until the end. It then shows one summary ("here is what I will switch on"). The user may say "change X"; the AI updates that answer, shows the summary again, and repeats until the user says yes. It then applies in one batch: `set` calls, then `add --yes`, all under one `--group` so one `undo` reverses setup.

**Questions, in order**, each with a recommended default; "defaults" accepts all in one message; choices are offered as a short list.

| # | Question | Default |
|---|---|---|
| 1 | Stack | Detected from the current folder (`package.json`, `Cargo.toml`, ...) and confirmed. Stored once per machine as a short free-text line. |
| 2 | Add-ons | Catalog rows matching the stack, plus plugins already installed. The user may name their own (local folder or repository). |
| 3 | Scout model | Haiku 5.5 |
| 4 | Worker model | The session model |
| 5 | How big jobs start | Ask once (`big_jobs` = `ask`) |
| 6 | Spend cap | $10 a month; "no cap" is a listed option |
| 7 | Which of your add-ons should workers also get? | None; suggest ponytail and caveman if installed |

Stack comes first (it decides recommended rows); the spend cap comes last (the model choices set the spend rate). Question 7 comes from the subagent ticket (section 10); it sits last and the build effort may place it with the add-on questions.

**Own add-on from a repository.** The AI calls `add --from <repo>` without `--yes` as soon as the user names it, shows the `review` block inside the add-ons answer, and carries the token into the summary. If the token expires before the final yes, the AI fetches a new review and asks again; it never applies on an old one. A local folder is listed with its contents and trusted after one yes.

**Failure mid-apply.** The AI stops at the first failed call, says in plain words what was applied and what was not, and offers "retry" or "undo all of setup". It never continues past a failure.

**Re-run** is an edit session: it skips finished install steps, shows the current value as the default ("scout model: Haiku 5.5, keep it?"), applies only changed answers, and uses the same summary-then-apply flow. Unchanged answers write no history.

**One step list.** One source file holds, per step: id, plain question text, options and default, and the exact `loadout ai` call that follows each answer. A build script generates both the `loadout-setup` skill and `docs/SETUP-FOR-AI.md` from it, and a test fails the build if either generated file is out of date. File format and the framing differences between skill and page are left to the build.

**Models.** Scout defaults to Haiku 5.5, worker to the session model. On `agy` the scout is `gemini-4-hydrogen-low`. A future host's cheapest fast model plays the scout role.

## 8. Spend cap

Source: [spend cap](https://github.com/AdithyaK3106/loadout-dev/issues/11).

- **Counts:** every scout call, every phase worker, every retry of either. Never the user's main session. Dev-only jobs like `loadout cards` do not count.
- **Measured:** scout calls by the exact dollars Claude reports (`total_cost_usd`); phase workers estimated from token counts and model with a price table shipped in the release, shown as "about $X". The `agy` scout counts as $0. ccusage is not the source (scout calls leave no transcript; it estimates from tokens; it needs Node and network; it cannot tell workers from the user's own subagents); it stays a dev-only cross-check.
- **Stored:** one ledger file per calendar month in the loadout home folder (for example `spend-2026-12.json`): running total split into scout and workers, plus the "ignore this month" flag. Local clock. Separate from events, which are pruned after 30 days.
- **Enforced:** the gateway keeps the month total in memory and re-reads the ledger every 5 scout calls (worst overshoot about 5 scout calls). A big job is checked once, at start. A started big job always runs all its phases, even if the cap is hit midway; routing then pauses and the next big job waits.
- **Cap-hit dialog:** the next prompt's hook line tells Claude once. Claude says in plain words that routing is paused at $X of $Y and offers: raise the cap (Claude asks for the number), ignore the cap this month, stay paused until next month, remove the cap. Staying paused is the default if the user does not answer. The status line then shows "paused: spend cap".
- **No early warning** (it would be a per-prompt notice). The status line always shows month-to-date spend and `status` reports it.

## 9. Big jobs

Source: [big jobs](https://github.com/AdithyaK3106/loadout-dev/issues/12).

- Run in phases, started by the scout's judgment. Default profile `standard`; the scout raises it to `strict` on risk (auth, payments, migrations). The user never picks a profile; profile flags and inline overrides are hidden.
- **The ask** keeps today's full plan card (PRD FR-C1 to FR-C3): design summary, per-phase model, add-ons and modes, write areas, MCP servers needing write approval, parallel phases, fix-loop settings, and one decision (Approve / Edit / Drop phases / Cancel), plus the estimated cost against the cap remaining.
- **Always proceed** is `checkpoint.mode` (`ask` default, `auto_approve`, `stop`). Setup question 5 only sets this key. The card is shown in `ask` mode only.
- **Cap interplay:** always-proceed never overrides a cap that is already hit. If the cap is not yet hit but the job's estimate exceeds what is left, the job proceeds silently and routing pauses afterwards.
- **Bypass mode** (`--dangerously-skip-permissions`): the big-job ask still appears (it is about cost and plan, not tool permission). Setup tells bypass users they can choose always-proceed; loadout never switches it on by itself. Guards (write areas, strict test-first, scout guard, write-approval asks) are unchanged; the setup summary says so and how to turn each off. Unchecked: whether phase workers inherit the session's permission mode (acceptance test, section 13).

## 10. What subagents and workers get

Source: [subagent add-ons](https://github.com/AdithyaK3106/loadout-dev/issues/15), [hook rewrite test](https://github.com/AdithyaK3106/loadout-dev/issues/16).

1. **Scout stays bare:** only `loadout_scout_context` and `loadout_plan_submit`.
2. **Workers** may pull in up to 3 extra skill cards per phase (card only, never the full file), each logged and visible in `loadout why`. They keep `loadout_find`, `loadout_describe`, `loadout_call`.
3. **Worker companions:** the setup answer to question 7 is stored and added to every phase worker's start context. Verify whether rtk already reaches subagents (it is a shell hook) before stating it.
4. **Other subagents** (Explore, general-purpose, the user's own): a `PreToolUse` hook with matcher `Agent|Task` appends "use these skills: ..." to the prompt via `updatedInput`. Card names only, at most 3, only for coding prompts where the router already picked add-ons, never for read-only Explore (the hook sees `subagent_type`). The hook must copy every input key and change only `prompt`. The main agent can override. The subagent itself gets no hook injection.
5. **Limit:** a subagent can only use skills it can load. Name only skills the subagent can see, or pass the card text. Untested with a user's full skill list in a real session. No fallback is needed.
6. **Framework agents** (Mode 2, `gsd-*`, ...) keep today's rule: add-ons through the same pipeline as workers.
7. **Visibility:** dev mode shows per subagent which add-ons it received ("none" otherwise). Normal mode is silent.

## 11. Start check, repair and updates

Source: [start check](https://github.com/AdithyaK3106/loadout-dev/issues/13), [backstop](https://github.com/AdithyaK3106/loadout-dev/issues/19), [instructions test](https://github.com/AdithyaK3106/loadout-dev/issues/22).

- **Tests only file reads, never a subprocess:** install manifest, hook entries and token in `settings.json`, scout and phase agent files, registry lock against the library, data folder permissions. `claude --version` and `claude mcp get loadout` stay in `loadout ai status`.
- **Budget:** hard 300 ms deadline. On timeout it says nothing and records "unchecked". No cached verdict. A healthy session is silent.
- **The line the AI gets** (one line, at most three problems, no paths): `[loadout] Broken: hooks missing, scout agent missing. Ask the user in plain words whether to repair, then run: loadout ai fix. Ask once this session.` Only problems `fix` can repair appear. Things that need the user by hand appear only in `status` under `needs_user`.
- **A "no"** snoozes that problem's start line for 7 days (`fix --snooze <id>`); `status` still lists it.
- **Repair consent:** `fix` without `--yes` returns the plan and a one-time plan token tied to that exact plan, expiring after 10 minutes, void if the broken state changed. Applying needs `--yes --plan-token`. Works under bypass mode. Repairs are undoable.
- **Update notice:** the gateway checks for a newer release at most once a day (a failure also waits a day) and caches it; the start check only reads the cache. Shown once per new version, and dropped while a repair line is shown. The AI says it in one line and runs `loadout ai update` only after a yes. `updates.notice false` switches it off.
- **Backstop for missing hooks.** If the SessionStart hook itself is missing, nothing runs. So at startup, before `server.connect()`, the gateway reruns the file-read hook check (`hookEvents`, `hookTokens`, `staleMatchers` in `src/core/install/doctor.ts`). On failure it sets a one-line MCP server `instructions` string (4,096-char cap, model-only, fixed at connect) and puts the same line on `loadout_status`. It cannot see `disableAllHooks` or managed-settings hooks.
- **The `instructions` line is a hint, not a visible warning.** In tests the model repeated it on plain turns but skipped it on a tool-using coding prompt, and whether the user sees it is untested. So the statusline must show a "needs repair" state whenever the gateway's file check fails. The spec does not promise the user will see the model's relay.

## 12. Uninstall

Source: [uninstall](https://github.com/AdithyaK3106/loadout-dev/issues/21). Today's code already reverses the install manifest and removes data only on request (`src/core/install/install.ts`, ARCHITECTURE §12.8).

- **Always removed:** everything loadout added to Claude Code, reversed from the install manifest in reverse order: hooks, MCP registration, bundled skill, statusline (previous one restored), permissions, PATH change; disabled plugins restored. Files the user edited since install are kept and listed.
- **Data is always asked about, with no default.** Choices: `--keep-data` or `--purge`. Data means the spend ledger, snoozes, undo history, library and the user's own add-ons.
- **Purge has two tiers.** Disposable state (spend ledger, snoozes, undo history, library cache) goes on one confirmation. The user's own add-ons need a second, separate confirmation, offering: export to a folder (default `~/loadout-own-addons`) then delete, delete without export, or keep them.
- **Plan then apply.** Uninstall prints what it will remove and keep, then acts after confirmation or `--yes`. Under an AI agent, `--yes` needs a plan token, like `fix`.
- **No terminal and no data flag:** refuse and change nothing. The error names both flags; `--yes` alone is not enough.
- **No undo.** Uninstall is a human command, not an `ai` verb. Reinstalling is the way back, and keeping data makes that work.
- The refusal to delete a folder that is the user's home, the Claude config folder, or not the folder the manifest recorded stays.
- Verify with `doctor --uninstalled`; the release check "uninstall back to the original state" stays.

## 13. Acceptance tests and definition of done

Source: [acceptance tests](https://github.com/AdithyaK3106/loadout-dev/issues/14).

**Dev mode** (`LOADOUT_DEV=1`): a one-line notice after each routed prompt, one row per prompt in a local metrics file, and `loadout status --dev` prints a summary. Without dev mode nothing extra is recorded. Six numbers: (1) routed share (coding prompts routed, out of prompts the model called coding); (2) loaded add-ons per prompt; (3) false skips and wrong add-ons, measured only against the labelled set; (4) hook latency p50 and p95; (5) cost per prompt (scout plus worker); (6) month-to-date spend against the cap.

**Thresholds:** routed share of coding prompts at least 95%; false skips on the labelled set at most 5%; chat prompts wrongly routed at most 2%; hook latency p95 at most 50 ms; start check under 300 ms; scout cost per routed prompt at most $0.01 (a guess, confirm once measured). The acceptance run also reports expected add-ons missed.

**Two layers.** Layer one is deterministic and free: a fake host replays scripted hook and tool calls, run on every CI push on Linux, macOS and Windows. Layer two is a real-model run: headless `claude -p` against the labelled set, run by hand before a release, capped at $1.50. Only layer two proves the main model really calls `loadout_route`; it must use the full real tool list.

**Eight required scenarios**, each run in normal and bypass permission mode:

1. Fresh install, AI-guided setup, then a first coding prompt is routed.
2. A chat prompt is not routed.
3. A big job reaches its plan card and runs to completion.
4. The spend cap is hit, routing pauses, and a started big job finishes.
5. A broken hook is found by the start check, a repair is offered, and a "no" snoozes it for 7 days.
6. `loadout ai add` then `undo` restores the exact prior state.
7. Re-running setup edits and does not duplicate anything.
8. The same flow works in both normal and bypass permission modes.

Add: one check that phase workers inherit the session's permission mode. Add uninstall scenarios when building section 12 (keep data, purge with own add-ons, no-terminal refusal, edited file kept); the acceptance ticket left uninstall out until specified, and it is now specified.

**Definition of done.** All scenarios pass in layer one on all three OSes; layer two meets the thresholds on Linux in one recorded run; this document has no open items; and the result is logged in `docs/SCORECARD.md`. Mac and Windows real-model walkthroughs stay deferred.

## 14. `agy` (experimental)

Source: [agy flow](https://github.com/AdithyaK3106/loadout-dev/issues/17).

`agy` has no prompt-submit event and the main model never routes there, so classify-then-route does not apply. The shipped variant: a `PreInvocation` hook fires only on `/load`, runs a separate `agy -p` scout on `gemini-4-hydrogen-low` with `--json-schema`, and injects the result as a `systemMessage`. It stays opt-in and experimental. Tool-call reliability and hydrogen's context window are undocumented; skills, subagents and MCP tools share a 20k-token customization budget. Not tested on macOS or Windows. So `/load` stays for `agy` only.

## 15. Build order (suggested)

1. `loadout ai` verbs, JSON envelope, plan and review tokens, one undo history with `--group`.
2. The routing line (shortened), `loadout_route` with `alwaysLoad` and prompt hand-off.
3. Setup step list, generator for the skill and `SETUP-FOR-AI.md`, drift test.
4. Spend ledger and the cap-hit dialog.
5. Start check, repair handoff, update notice, gateway backstop, statusline "needs repair".
6. Subagent hook and worker pulls and companions.
7. Uninstall changes.
8. Remove the old commands per the migration table, shrink the guide, write the developer doc.
9. Dev-mode numbers, labelled set, the scenarios, then the $1.50 real-model run and the SCORECARD entry.

## 16. Open facts to check while building

Checked 2026-12-03 on Linux, Claude Code 2.1.334, headless, with 94 tools and four MCP servers in the session.

| Fact | Found |
|---|---|
| Routing reliability, full tool list | Sonnet 5.5, 40 labelled prompts: 20/20 coding routed (always the first tool), 0/20 chat routed. |
| Routing on a weaker model | Haiku: 16/20 coding routed, 0/20 chat. Under the 95% line; open as an owner choice (NIGHT-QUESTIONS 2). |
| What the user sees (`instructions` line, collapsed `loadout_route`) | The instructions line reaches the model (and subagents), which may repeat it. The on-screen look is not observed: owner check (NIGHT-QUESTIONS 1). |
| Phase workers inherit permission mode | Yes: a subagent's hooks reported the session's `acceptEdits`; no agent file sets `permissionMode`. |
| rtk reaching subagents | Project `PreToolUse` Bash hooks fire for subagent calls (with `agent_id`), so rtk's hook runs there. Its rewrite itself was not compared. |
| Named skills loadable by subagents | Yes, when the links are in a skills folder Claude Code reads (checked with project skills linked mid-session). |
| `updatedInput` from an `mcp_tool` hook | Honoured: the subagent's task ended with "use these skills: ...". |
| Transcript flushed at `SubagentStop` | Yes: usage lines were already in the file when the hook ran. |
| Slash-command list (section 4) | Built as written: status, why, on, off. |
