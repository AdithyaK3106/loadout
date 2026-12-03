---
name: loadout-setup
description: Set up or change loadout (the add-on router) with the user. Use when asked to "set up loadout", change its settings, add-ons or spend cap.
---
<!-- GENERATED from src/core/setup/steps.ts by scripts/gen-setup.ts (bun run embed). Do not edit. -->

# Set up loadout

## Before you start

1. Run `loadout ai status`. It prints one JSON object; so does every `loadout ai` command. None of them ever prompts: a missing input comes back as `needs_input`, and you ask the user in chat.
2. Setup changes nothing until the user has accepted the summary. Asking questions, `status`, `catalog`, `models` and `add` without `--yes` write no settings.
3. If setup was done before, this is an edit: offer each current value from `status` (`data.settings`, `data.on`) as the default ("scout model: haiku, keep it?"), skip finished install steps, and apply only what changed.

## Questions

Ask them in this order, each with its recommended default and a short list of choices. The user may answer "defaults" to accept all of them in one message.

### 1. What do you build with in this folder?

- Choices: Detect it from package.json, Cargo.toml, go.mod, pyproject.toml and the like, then ask the user to confirm or correct it. It is stored once per machine as a short free-text line.
- Default: what you detected
- After the user accepts the summary:
  - `loadout ai set stack "<one short line>" --group <group>`

### 2. Which add-ons should be on?

- Choices: Run `loadout ai catalog`. Offer the rows that fit the stack and the plugins already installed. Say each row's `warn` text. The user may name their own (a local folder or a repository): see "Own add-ons".
- Default: the catalog rows matching the stack, plus the installed plugins
- After the user accepts the summary:
  - `loadout ai add --on <key>... --off <key>... --yes --group <group>`
  - `loadout ai add --from <folder or owner/repo> --yes --review-token <review_token> --group <group>`

### 3. Which model should the scout (the small router) use?

- Choices: haiku, sonnet or opus (`loadout ai models`). On Antigravity the scout is fixed.
- Default: haiku (Haiku 5.5)
- After the user accepts the summary:
  - `loadout ai set scout_model <haiku|sonnet|opus> --group <group>`

### 4. Which model should big-job workers use?

- Choices: session (the same model as the chat), haiku, sonnet or opus.
- Default: session
- After the user accepts the summary:
  - `loadout ai set worker_model <session|haiku|sonnet|opus> --group <group>`

### 5. How should big jobs start?

- Choices: ask (show the plan and ask once) or always (always-proceed: start without asking). Users who run in bypass mode may choose always-proceed; never choose it for them.
- Default: ask
- After the user accepts the summary:
  - `loadout ai set big_jobs <ask|always> --group <group>`

### 6. What is the monthly spend cap for loadout's own models?

- Choices: A dollar amount, or none for no cap. It counts the scout and big-job workers, never the user's own session.
- Default: 10 (dollars a month)
- After the user accepts the summary:
  - `loadout ai set spend_cap <number|none> --group <group>`

### 7. Which of your add-ons should big-job workers also get?

- Choices: Add-on keys from the catalog. Suggest ponytail and caveman when they are installed.
- Default: none
- After the user accepts the summary:
  - `loadout ai set companions <key,key|none> --group <group>`

## Own add-ons

- A repository: run `loadout ai add --from <owner/repo>` (no `--yes`) as soon as the user names it. Show the `review` block (files, what each does, scripts, network lines, tool permissions) and keep the `review_token`. It lasts 10 minutes. If it expired before the final yes, fetch a new review and ask again; never apply an old one.
- A local folder: run `loadout ai add --from <folder>`, show its contents, and trust it after one yes (no token).

## Summary, then apply

1. Show one summary: "here is what I will switch on", with every answer. In bypass mode (`--dangerously-skip-permissions`) add: loadout still asks before a big job unless you chose always-proceed, and its guards (write areas, test-first in strict runs, the scout guard, write-approval asks) stay on. `big_jobs always` turns the plan ask off; `gates: { semantic: false }` in loadout's config.yaml turns the phase gate off; the write-area and test-first guards have no switch and give way after two blocks.
2. The user may say "change X": update that answer and show the summary again. Repeat until they say yes.
3. Pick one group id (for example `setup-` plus the date and time) and use it for every call, so one undo reverses all of setup. Run the `set` calls, then the `add` calls.
4. Stop at the first call that returns `"ok": false`. Say in plain words what was applied and what was not, and offer "retry" or "undo all of setup" (`loadout ai undo --id <group>`). Never continue past a failure.
5. When done, run `loadout ai status`, report anything under `needs_user`, and tell the user to restart their Claude Code sessions.
