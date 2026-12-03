# Tool scorecard

What we learn about each tool while building loadout with it. This isn't a controlled A/B test: milestone A (test-heavy platform work) and milestone B (feature work) are different kinds of work, so read the framework comparison as indicative, not exact.

## Set-up (2026-11-12)
| Tool | Version / pin | Scope | How it's measured |
|---|---|---|---|
| GSD (get-shit-done-cc) | 1.42.3 (npm), `--local`, full profile | `.claude/` (67 commands, 33 agents, 9 hooks) | ccusage per session; `.planning/` artifacts; `/gsd-stats` |
| Superpowers | official marketplace, sha bb92a777 | project plugin (disabled during A) | ccusage per session; plan/test artifacts |
| Ponytail | 5.3.3 @ 96608e0 | project plugin; ledger on, webhook off | `~/.config/ponytail/band/<project>.csv`; `/ponytail-review` |
| Caveman | 4.1.0 @ 3dc497a | project plugin | `caveman-stats` (SessionEnd records) |
| RTK | 1.2.0 (`~/.local/bin/rtk`) | project PreToolUse Bash hook `rtk hook claude` | `rtk gain` |
| ccusage | 20.0.50 | npx, no install | `npx -y ccusage@20.0.50 session` / `daily` |

## Install observations
- **GSD:** the installer linked `gsd-sdk` into npm's temporary npx cache, which breaks when the cache is cleared. Fixed by pinning it with `npm i -g get-shit-done-cc@1.42.3` and re-linking. Its hooks hard-code `~/.nvm/versions/node/v24.21.0/bin/node`, so changing Node versions breaks them. (Lesson for loadout D19: a self-contained binary avoids both problems.) A full-profile install is about 12k tokens of cold-start context, according to GSD's own help; the `--minimal` profile is about 700.
- **RTK:** `rtk init` without `-g` only writes instructions into CLAUDE.md; the hook is user-wide only. Added a project-level hook by hand. The hook returns `updatedInput` **without** `permissionDecision`, so it doesn't skip permission prompts; the loophole assumed in ARCHITECTURE §7.3 is already closed in 1.2.0.
- **Ponytail / Caveman:** hooks reviewed before install. Local-only Node scripts (git ls-files, local stats). Ponytail's webhook is off unless a URL is set.
- **Superpowers / GSD conflict:** both want to own the workflow, so only one is enabled per milestone. This is the `framework` exclusive group from `conflicts.yaml` in practice.

## Setup check (milestone A, session 1, 2026-11-12)
- **Working:** GSD 67 commands (`.claude/commands/gsd/`) + 33 agents load; `gsd-sdk` v1.42.3 resolves. Ponytail and Caveman SessionStart hooks fire. RTK hook rewrites Bash (`ls` → `rtk ls`, 60–94% saved on listings); exit codes survive. Superpowers is `false` in `enabledPlugins` and none of its skills load.
- **RTK noise:** every rewritten command prints `[warn] No hook installed — run rtk init -g`. RTK only detects the user-wide hook, so the working project hook is reported as missing. Costs tokens on every Bash call and is misleading.
- **RTK lossy `ls`:** `ls -la a b c` came back as one merged list with no per-directory headers, so you can't tell which file is in which directory. Run `ls` once per directory, or bypass RTK when structure matters.
- **Status line contention:** Ponytail, Caveman and GSD each ask for the single `statusLine` slot. None is configured yet. Same problem loadout's own status line (PRD extras) will hit.
- **gh:** token still invalid. `gh auth status` (gh 2.46.0) exits 0 even then, so scripts can't trust its exit code.

## GSD ingest-docs run (milestone A, session 1)
- **Cost:** 2 classifiers (PRD 776 s / 31k tokens; ARCHITECTURE 39 s / 32k) + 1 synthesizer (776 s / 171k). About 26 min of wall-clock before the first gate.
- **Value (good):** the synthesizer found real spec defects nobody had caught: PRD says S1–S16 but ARCH lists S1–S17; D10 (Gemini in v3) contradicts PRD §10 and ARCH §15 (v2.0); D19 rules out ARCH's Node SEA fallback for S11; fix-loop escalation is off by one; the smart-skip pseudo-code skips non-English prompts against FR-R9; PRD scenario IDs S1–S12 collide with the Phase 0 test IDs. It auto-resolved 15 and raised 4 genuine ambiguities (D3 cap scope, 3-phase tier, strict semantic gates, NFR-5 scope).
- **Friction (bad):**
  - Only ADR files produce locked decisions. D1–D23 live in the PRD, so the classifier set `locked: false`; the synthesizer locked them only because the classifier note quoted CLAUDE.md.
  - The classifier spec wants a SHA-256 in each output filename, but the agent has no Bash tool, so both classifiers improvised names.
  - **False-positive BLOCKER:** two companion docs that link to each other count as a "cross-ref cycle". The v1 conflict engine allows no override ("no exceptions"), so a normal PRD + SPEC pair hard-blocks ingest.
  - The ingest workflow sends `gsd-roadmapper` a `new-project-from-ingest` mode that the agent definition doesn't document.
  - The staging folder `.planning/intel/` is written before the gate, so a plain re-run auto-detects `merge` mode instead of `new`.
  - ingest-docs never writes `.planning/config.json` (only new-project does). Created it with `gsd-sdk query config-new-project` using defaults (balanced, all gates on).
  - `gsd-tools commit` writes its own message without our co-author trailer; amended by hand.
- **Blocker fix (GSD's way):** removed `./PRD.md` from ARCHITECTURE's `cross_refs` and re-ran the synthesizer (402 s / 176k). The cycle cleared. Not deterministic: same inputs, 9–39 lines changed per intel file, +1 warning (SCN-3 tier), +6 INFO.
- **Roadmapper** (528 s / 153k): 7 phases, 33 new milestone-A requirement IDs, coverage checked by script. It handled the undocumented ingest mode fine. It raised good scope questions: whether fallbacks that live in milestone B components count for Phase 0 exit, S11 runs only 3 of 10 targets in CI, `ipc.ts` may have no v0.1 user (YAGNI), and S7 touches real synced plugins, so it needs backup and restore.
- **Ingest total:** 5 agents, ~564k subagent tokens, ~45 min wall-clock, 4 user gates (discovery, blocker, 2 × warnings).

## GSD plan-phase 1 / discuss-phase 1 (milestone A, session 1)
- plan-phase found no `CONTEXT.md` and offered discuss-phase first (the user chose that). By design it exits plan-phase, and you re-run it afterwards.
- **discuss-phase default mode is one question per turn:** 4 areas, 13 decision questions plus 5 navigation prompts ("more or next?", "ready?"), so 18 dialogs. The user picked the recommended option every time and then interrupted to ask whether more questions were coming. `--batch` (2–5 per turn) or `--auto` would have fit better. Lesson for loadout: batch questions and say up front how many are left.
- **Good:** CONTEXT.md is a compact, numbered decision list (D-01…D-13) with canonical refs and line numbers. The discussion log keeps the alternatives. The checkpoint JSON after each area makes it resumable.
- **Seams:**
  - `init.plan-phase` reports `agents_installed: false` and lists all 33 agents as missing for a `--local` install, even though they load fine. The flag isn't used, so it's harmless.
  - GSD's rule "no direct edits to STATE.md/ROADMAP.md, use `gsd-sdk query`" lives in `universal-anti-patterns.md`, which ingest-docs never loads. So I had already edited those two files with a script before learning the rule.
  - GSD's own `commit` helper leaves out our co-author trailer, so its commits look different from ours.
- **Researcher** (sonnet, 171 s / 76k): well grounded. It ran real experiments on this machine (Bun 1.4.4 coverage, tsc 7.0.2 strict, detached-group kill, ESRCH/EEXIST), fetched cross-spawn's escape source, and found real spec gaps:
  - Lock reclaim race.
  - `.bak` refresh can overwrite the last good copy.
  - `PATHEXT`/`ComSpec` are missing from the reduced env.
  - ARCH §8.12 has a "Retryable" column, not a fail-open one.
- **SECURITY (bad):** the researcher's agent definition runs `pip install slopcheck --break-system-packages` without asking. It installed `slopcheck` 0.6.1 (third-party, from github.com/0xToxSec) into `~/.local` at 22:11. Then `slopcheck install typescript @types/bun` tried to install our npm names with **pip**; only PEP 668 stopped it. A supply-chain "check" that installs unreviewed code is itself the risk. Removal: `python3 -m pip uninstall slopcheck --break-system-packages`. Lesson for loadout: vendored framework agents need the same pin-and-review rule as the code we install (D-locked "pin third-party code").
- **UI gate false positive:** plan-phase's frontend check is a case-insensitive regex for `UI|form|view|…`. It matched "b**ui**lds" and "plat**form**" in a phase with no UI, and by design exits to demand a UI-SPEC. Bypassed with GSD's own `--skip-ui` flag.
- **Pattern mapper** runs by default even on an empty repo (nothing to map; 44 s / 40k).
- **Planner** (opus, 947 s / 189k): 5 plans in 2 waves, commit `4e21e57`. Found a real bug in cross-spawn 7.0.6 escaping (fuzz-tested) and ported the original algorithm instead. Kept the open assumptions A1/A2 to one labelled spot each. Committed with plain git rather than gsd-sdk to keep the co-author trailer.
- **Paused at the usage limit, then resumed the next day.** GSD's files made the resume trivial.
- **Checker loop** (3 rounds, sonnet):
  - **Round 1:** 1 blocker (RESEARCH open questions not marked RESOLVED, which is only bookkeeping) and 3 warnings. One warning was real: the plan quietly deviated from PLAT-05's "prefer real executables", and that went to the user as a decision.
  - **Round 2:** passed, with 2 real warnings: a lock-race test that overstated its guarantee and would flake, and an implicit shim case.
  - **Round 3:** clean.
- **Decision-coverage gate:** a deterministic tool counted 1 of 13 decisions covered, because it only accepts D-IDs cited in `must_haves`, and the plans cited them only in task text. Fixing it took a re-plan round (73k).
- **Post-planning gap analysis:** it compares the whole REQUIREMENTS.md against one phase, so it reports "106 of 114 not covered", which is noise.
- **plan-phase total:** 8 agent runs, about 706k subagent tokens, about 27 min of agent time, 5 plans in 2 waves.
  - Real catches: the cross-spawn 7.0.6 escaping bug (fuzz-tested), the `.bak` overwrite hazard, the stale-lock reclaim race, the flaky test, and `PATHEXT`/`COMSPEC` missing from the reduced env.
  - Cost: a 1,079-line plan set for ~6 small source files.
- **Running GSD total before any code:** about 1.3M subagent tokens across 15 agent runs.

## GSD execute-phase 1 (milestone A, session 2)
- **Wave 1 (01-01):**
  - The first executor stopped right at the package-legitimacy checkpoint (36k tokens, 10 s, no work done).
  - I verified both packages with `npm view` (Microsoft and DefinitelyTyped publishers, no install scripts). The research's claim that "TS 7.0.2 was published today" was wrong: it was published 2026-07-08.
  - A fresh continuation executor did Tasks 2–3 (49k, 78 s): 3 commits, 4 tests passing.
  - `worktree.cleanup-wave` merged and removed the worktree cleanly.
- **Seams:**
  - The checkpoint flow says to use a `continuation-prompt.md` template that doesn't ship in 1.42.3, so I wrote the continuation prompt from the workflow's field list.
  - The post-merge gate documents `workflow.build_command` / `workflow.test_command` overrides, but `gsd-sdk query config-set` rejects both as "Unknown config key". Auto-detect then picked `npm run build`, which hits our Phase-2 stub that exits 1 on purpose, so the gate reported a false build failure. It also picked `npm test`, which works because the script calls `bun test`.
  - Typecheck in the main checkout first failed only because `node_modules` isn't there after a worktree merge. `bun install --frozen-lockfile` fixed it. GSD's gate doesn't install dependencies.
- **Wave 2:** 4 executors ran in parallel worktrees, dispatched one at a time as the workflow says (to avoid `.git/config.lock` races). They used 45–62k tokens and 79–151 s each. All merged cleanly, with 86 tests passing.
  - 3 of 4 executors wrote tests and code in one commit, so there's no RED/GREEN split.
  - Plans' grep checks dictated quote style, so `fsx.ts` uses single quotes and the rest of the code double quotes.
  - The 01-05 executor skipped its acceptance greps; I ran them.
  - One executor wrongly thought `.planning/` was gitignored. From the main repo, the worktree path sits under `.claude/`. It was harmless.
- **Code review** (opus, 515 s / 109k):
  - **High value.** It found 2 real critical bugs the plan-checker and executors missed:
    - `writeFileAtomic` turned 0600 into 0644 and replaced symlinks. Loadout will rewrite `~/.claude.json`, which can hold secrets.
    - Windows `npx.cmd` arguments were escaped only once, which allows command injection.
  - It also found 11 real warnings: lock release by a non-owner, PID-reuse deadlock, `killTree(1)`, `undefined` written as text, and two tests that prove less than their names say.
  - **Seams:**
    - The SUMMARY file-scope parser only reads `- item` lists. Summaries 01-01 and 01-02 use `[a, b]` lists, so `errors.ts`, `paths.ts` and `term.ts` would have silently dropped out of review. I used `--files` instead.
    - `--fix` is documented on `/gsd:code-review`, but it lives in a separate `code-review-fix.md` that the command never routes to.
- **Code fix** (gsd-code-fixer, 475 s / 129k): 13 of 13 fixed, one commit each, 97 tests passing. Two fixes changed behavior and went to the user: the 10-minute lock hold cap (kept, ARCH updated) and relative path overrides (now all ignored, done via `/gsd:fast`).
- **`/gsd:fast` contradicts GSD's own rule:** it says `git add -A`, while the universal anti-patterns say never use it. I staged specific files.
- **Verifier** (sonnet, 40 s / 46k): status `human_needed`. 5 of 5 criteria and 6 of 6 requirements are verified on Linux. The only open item is the cross-OS CI run, which is blocked by `gh auth`. It returned the report but did not write `VERIFICATION.md`: its instructions conflict with the "Create VERIFICATION.md" prompt, so the orchestrator wrote the file. I resolved its "fresh clone" doubt by cloning into the scratchpad (install, typecheck and 97 tests all pass).
- **Phase 1 complete (2026-11-13):** 6 source files and about 99 tests. The CI item stays open in `01-HUMAN-UAT.md`.
  - **execute-phase total:** 11 agent runs (6 executor runs, review, fix, verifier), about 600k subagent tokens.
  - **Milestone A so far:** about 1.9M subagent tokens, 26 agent runs, and roughly 25 user questions/gates. Value: 2 critical bugs and about 20 real defects caught before Phase 2.
  - **Cost:** heavy ceremony, and about 15 GSD seams or bugs hit (each logged above).

## GSD Phase 2 (milestone A, session 2)
- **discuss-phase `--batch`:**
  - 4 areas, 12 questions, in 5 dialogs (1 to pick areas, 4 to answer). Phase 1 took 18 dialogs.
  - The user again picked every recommended option.
  - `--batch` says to ask plain-text numbered questions. I used multi-question AskUserQuestion dialogs instead, because the user's CLAUDE.md asks for multiple-choice.
  - I skipped the navigation-only "more / next / ready?" prompts. Lesson for loadout: batch questions and skip filler prompts by default.
- **Researcher** (sonnet, 312 s / 133k): the prompt banned host installs, and nothing was installed (slopcheck was not reinstalled).
  - It verified on this machine that all 10 targets build and that the compiled probe connects as an MCP server inside a sandboxed HOME/CLAUDE_CONFIG_DIR.
  - Startup p50: hook 51 ms, MCP 77 ms.
  - It found two traps:
    - `--bare` skips hooks.
    - A whole-tree checksum of `~/.claude` would always fail, because the live session rewrites it.
  - **New risk:** the probe binary is 109.85 MB, against NFR-10's cap of 110 MB.
- **Pattern mapper** (sonnet, 70 s / 54k): 19 of 23 files have analogs now that Phase 1 code exists. It was useful this time, where Phase 1's run was empty.
- **Planner** (opus, 1134 s / 231k): 6 plans in 4 waves.
  - With my Phase 1 lessons fed in, decision coverage passed 12 of 12 on the first try, and the dash-list SUMMARY and quote-style issues were avoided.
  - Good calls:
    - A harness failure (timeout, auth or budget) is never recorded as a no-go, so a setup problem can't trigger the D19 alarm.
    - The probe's usage errors exit 1, not 2, because exit 2 blocks the prompt in Claude Code.
    - The token step offers a mode where the token never enters the agent session.
  - Seam: the pattern mapper doesn't commit PATTERNS.md, so it was left untracked.
- **Checker loop** (3 rounds):
  - **Round 1:** 3 warnings. The worst: a verify step grepped for an Opus co-author line that a Sonnet executor wouldn't write (the subagent attribution differs).
  - **Round 2:** 1 blocker, the RESEARCH "Open Questions not marked RESOLVED" bookkeeping again. Round 1 missed it, so the checker isn't consistent across rounds. I made the 4-line doc fix myself rather than spend a planner run (a deviation).
  - **Round 3:** clean.
- **plan-phase 2 total:** about 690k subagent tokens across 8 runs, 36 min of agent time. Gates passed: 4 of 4 requirements, 12 of 12 decisions.
- I pre-checked the package legitimacy with `npm view` so the user could approve it together with the plan. The MCP SDK pulls in 17 dependencies, including `cross-spawn`, which Phase 1 chose not to add directly.
- **execute-phase 2:** 4 waves, 6 plans, 7 executor runs (45–60k tokens each, 1.5–8 min). Merges went cleanly through `worktree.cleanup-wave`.
  - **Seams:**
    - Executors have no `node_modules` in their worktree. One symlinked the main repo's `node_modules`, which `git worktree remove --force` could have walked into. I removed the link before cleanup and told later executors to run `bun install` instead.
    - `cleanup-wave` merged the first worktree, then blocked with `branch_mismatch` on retry, leaving the second unmerged. Fixed by a manual prune plus re-running it for the remaining entry.
  - **Checkpoints:** I passed the package approval to the executor up front, and presented 02-06's token step directly instead of spawning an agent just to stop.
- **Live S11 (user):**
  - The first try failed in `claude setup-token`: the browser sent `localhost` to `::1` while the login server listened on `127.0.0.1`. Editing the URL to `127.0.0.1` fixed it.
  - The second try returned `401`, because `read -rs` kept only the first line of the wrapped token.
  - Token entry through the terminal proved too fiddly; the fix was a simpler entry path.
  - **Result:** S11 GO (3 of 3), hook p95 69 ms, MCP init p95 77 ms, about $0.006 in total.
  - The harness worked as designed: the 401 counted as a setup error, not a no-go.
  - Discovered: Claude Code 2.1.323 sends MCP `server/discover` before `initialize`.
  - NFR-10 raised to 130 MB (windows-x64 is 115.7 MB).
- **Code review** (opus, 448 s / 122k): 1 critical and 8 real warnings.
  - The critical one: fixture scrubbing missed escaped and renamed values, so committed fixtures held session IDs, and a Windows run would have leaked the home path.
  - Others: Bun auto-loads `.env`, which could start paid spikes from `bun test`; failed runs overwrote fixtures; `measureStartup` could hang; a `/tmp/CLAUDE.md` would inject into every spike.
  - Fixer (565 s / 109k): 9 of 9 fixed, fixtures re-scrubbed.
  - Seam: the SUMMARY scoping now works (dash lists), but the parser drops root-level files such as `package.json` (it requires a `/`).
- **Pattern across both phases:** GSD's code review is the step that pays for itself. The plan-checker loop mostly polishes bookkeeping.
- **Verifier** (sonnet, 43 s / 41k): wrote VERIFICATION.md once the prompt asked it to explicitly. Status `human_needed`: runner failure paths were only typechecked, and macOS/Windows S11 waits for Phase 7.
- **Phase 2 complete (2026-11-13):** S11 GO on Linux.
  - **Totals:** plan-phase about 690k subagent tokens; execute-phase (7 executors, review, fix, verifier) about 650k.
  - **Milestone A so far:** about 3.2M subagent tokens over 2 of 7 phases.

## GSD discuss-phase 3 (milestone A, session 3)
- **Default mode, no flags.** The workflow suggested 4 gray areas, written in spec jargon (`mcp_tool`, `${path}`, `ipc.ts`, tool search).
- **The jargon lost the user.** The first dialog came back empty, and on retry the user asked for a proper explanation because the concepts were new.
- **What worked:** a plain-prose explainer instead of more dialogs. It covered what a hook is, a table of the 6 spikes (question, why loadout cares, backup plan) and the 4 decisions with a pick each. The user then took every recommendation in one reply. That made 3 dialogs in total (Phase 1: 18, Phase 2: 5).
- **Seams:**
  - The workflow assumes the user knows the domain. Its gray-area dialog shows only a label plus 1–2 lines, and the dialog can hide the text written above it.
  - The workflow's rule for free-text answers ("ask your follow-up as plain text") turned out to be the right fallback.
- **Lesson for loadout:** loadout's checkpoint and `/loadout-why` must explain in plain words what a choice does before asking for it. A spec-term label alone isn't enough.
- **Cost:** no subagents (advisor mode is off). All the work was orchestrator reads of PROJECT, STATE, ROADMAP, REQUIREMENTS, ARCH §8.2/§14 and the harness code.

## GSD plan-phase 3 (milestone A, sessions 3–4, 2026-11-13/14)
- **Researcher** (sonnet, 696 s / 218k): the strongest research run so far. It made $0 measurements with a fake token, since hooks fire before the API call. Findings:
  - S14 env signals (`CLAUDE_CODE_ENTRYPOINT`, `CLAUDE_CODE_SESSION_ATTENDED`).
  - `${path}` substitution behavior.
  - Tool search is on by default for Haiku and turned off with `ENABLE_TOOL_SEARCH=false`.
  - A failing Bash command fires `PostToolUseFailure`, not `PostToolUse`. This is a real spec gap for ARCH §7.5/§8.2 and goes to milestone B.
  - Onboarding seeds that let the tmux driver skip first-run screens.
- **Environment drift caught:** Claude Code auto-updated the global `claude` to 2.1.325 overnight, which would have made every spike refuse to run. The user chose to have the harness run the pinned 2.1.323 binary by path (new decision D-14) rather than relink or bump the pin.
- **Pattern mapper** (sonnet, 87 s / 82k): useful this time, unlike in Phase 1. It found the 4 hard-coded `"claude"` call sites, 2 tests that assert them, and the real test layout (`test/unit/spikes/`), which the research had wrong.
- **Planner** (opus, 1,751 s / 322k): 12 plans in 7 waves for 6 spikes. Every human step is a checkpoint (token, S16 cost approval). A $0 preflight comes before anything paid, and PLAT-07 is a conditional branch.
- **Checker loop:**
  - **Round 1:** 1 bookkeeping blocker (open questions not marked RESOLVED again, the same as Phase 1) and 3 warnings.
  - **Round 2:** passed, with 2 real design flaws:
    - S16 sent its context through the hook type S1 is testing, so an S1 failure would look like a tool-search failure.
    - S1 threw a harness error on an event that never fires, instead of recording a no-go.
  - The user chose to fix them.
- **Orchestrator catch:** the planner's first S16 fix judged delivery by what the model replied. Any session where Haiku ignored the context would then be thrown away as a harness error, which inflates the 29/30 pass bar. I sent it back to judge delivery from hook-side evidence only. The checker did not flag this, so a reviewer reading for self-consistency can miss a measurement-bias flaw.
- **Seams:** the UI gate false positive again (this time "req**ui**rements"); the gap analysis is noisy again ("106 of 114"); `agents_installed: false` again.
- **plan-phase total:** 8 agent runs, about 1.0M subagent tokens, about 52 min of agent time.
  - 12 plans for roughly 10 test-harness files plus a conditional `ipc.ts`.
  - The review loops caught 3 real result-validity flaws before any code existed.

## GSD Phase 3 (milestone A)
Outcome: all six spikes ran on Linux against Claude Code 2.1.323. S1, S5, S10, S14, S16 are go; S4 is no-go for loop and scheduled prompts (timing fallback proven). PLAT-07 (`ipc.ts`) was deferred because S1 was all-go. Spike spend: about $0.14 in total (S16 $0.115, S1 $0.009, S5 $0.007, S11 $0.006). The S16 estimate was $0.22; it came in lower.

What worked:
- Wave execution: 12 plans over 7 waves. Wave 3 ran 4 parallel worktrees and merged cleanly.
- Planning caught result-validity flaws before any code existed (the D-14 pin, the S16 delivery-bias flaw, the S1 harness-error flaw). A free preflight (S14, plus smoke runs of the other spikes against a fake token) found no harness defects before any money was spent.
- The user approved each paid step (S16 cost, token file) at a checkpoint.

What got in the way:
- The key-link checker reports a false "Source file not found" when a `from` field holds a symbol name.
- `state.add-decision` and `record-metric` failed on positional args; executors retried with flags.
- `state.advance-plan` reported a plan counter that does not match the summaries.
- A `.bak` ledger file was left untracked (now gitignored, 1af5dda).
- The orchestrator ran the money and token waves sequentially on the main tree, not in worktrees. This is slower but safer for secrets.
- Paid spikes with a failing model wait out `holdMs` (180 s) per arm, so an auth failure is slow.

Code review gate (`/gsd:code-review 3`, standard depth, 30 files): 2 critical, 9 warnings, 6 info.
- **Most valuable catch of the phase:** CR-01 showed the recorded S10 result was wrong.
  - The judge matched prompt text that Claude Code echoes back inside `tool_response`. So it reported "hook saw the final answer" when the hook really saw only a launch-ack (`async_launched`).
  - The executor's own tests passed because their fixtures used an invented response shape, not the real one.
  - The planner, plan-checker, executor self-check and the user-facing review all missed it. I had already told the user the wrong conclusion.
  - Lesson: unit-test judges against real captured fixtures, not hand-written shapes.
- The other findings were also real: a tmux test crashed on hosts without tmux, the ledger kept unscrubbed temp paths and session ids, there was no Ctrl-C cleanup of the token-carrying tmux server, the Windows sandbox was blocked by the user's CLAUDE.md, and fixture finalizing was unsafe.
- `gsd-code-fixer` fixed all 11 critical and warning findings in atomic commits, and re-ran S10 (about $0.02).
  - S10 is still a go, with a better answer: by default the subagent runs in the background, so the hook sees only the launch-ack. `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1` forces foreground, and then the hook sees the final result.
  - `CLAUDE_CODE_FORK_SUBAGENT=0` does nothing.
- The fixer hit the 5-hour usage limit partway through. Resuming it with SendMessage picked up cleanly from its uncommitted WR-04 work.

Ponytail, Caveman and RTK: no notable effect recorded this phase.

## GSD Phase 4 (milestone A)
Outcome: S2, S3 and S7 are go on Linux (Claude Code 2.1.323). S8 pickup is no-go, with two proven fallbacks (`/reload-plugins`, `claude --continue`). Total paid spike cost (Phase 4): about $0.21, an upper bound. Recordings: S2 $0.033, S8 $0.017, S3 $0.075, S7 $0. Captures: S2 $0.036, S8 $0.052, S3 $0.046.
- The S2 and S8 recordings were corrected after code review CR-04 (the old totals were $0.114 and $0.143). They are re-derived from the fixtures.
- The S2 and S8 capture figures are probably overstated by the same bug. Their fixtures aren't committed, so they can't be recomputed. Fallback-proof audit: no missing proofs.

What worked:
- Phase size: 7 plans over 6 waves. Phase 3 used 12; the planner was told to plan smaller, and did.
- discuss-phase `--auto` picked every recommended option with no questions, as the user asked ("dont ask any questions, i approve everything").
- Research found a free registry signal (`init.agents`/`skills` on every turn). That made most pickup measurement free and predicted S8's no-go before any money was spent.
- Plan-checker blocker: it blocked an auto-restore that would have overwritten live-session edits to the real `settings.json` and plugin files. The orchestrator made restore manual-only: a guard trip reports and writes nothing, and only `bun run spike --restore <backup>` writes. The checker took 2 iterations.
- D-07 (judges tested on real payloads before recording) worked: no CR-01-style judge bug showed up. S2 found that an unknown skill fires no hook at all, and S8 found that agent-not-found arrives as PostToolUseFailure. Both were settled by real captures before any judge was finalized. One harness fix during execution: S3's launch-wait recommendation was computed from the sweep, since the plan's fixed 4 s was too short.

What got in the way:
- The UI-gate false positive fired again (its grep runs over the whole roadmap section). The orchestrator skipped it.
- SDK state tooling: `state.record-metric` and `state.add-decision` keep failing on arguments, and `state.advance-plan` miscounts `current_plan`. `check.decision-coverage-plan` returned an empty result.
- S8 cost bug: S8's reported cost sums cumulative `total_cost_usd` across result events, so it is overstated. S3 uses the last cumulative value. Known harness bug, left for a follow-up.

Ponytail, Caveman and RTK: no notable effect recorded this phase.

## GSD Phase 5 (milestone A)
Outcome: S6, S9, S15 and S17 are go on Linux (Claude Code 2.1.323). S6: a subagent cannot call AskUserQuestion (TUI 3/3; `-p` inconclusive). S9: a SubagentStop agent hook reads files and transcript and blocks once (corrected after review: model go 3/3, cost flaky; see below). S15: parallel worktree agents work, edits stay uncommitted, same-file pair conflicts. S17: a missing model gives a hard error the classifier detects. Total paid spike cost (Phase 5): about $0.25 (S6 $0.06, S9 $0.083 + $0.062 re-record, S15 $0.043, S17 $0.013). No missing proofs.

What worked:
- Phase size: 5 plans over 5 waves, versus 7 in Phase 4 and 12 in Phase 3.
- discuss-phase `--auto` picked the recommended options under the user's blanket approval.
- The free preflight plus real-capture flow worked: judges were proven on real payloads before any recording, and no CR-01-style judge bug appeared.
- Phase cost stayed far under the $1 cap.

What got in the way:
- A rate-limit pause during planning.
- S6: Claude Code 2.1.323 auto mode changed the TUI footer, so `waitReady` timed out. Fixed in s6.ts only; the shared harness may break other TUI spikes (S14). Follow-up for Phase 7.
- S17: the retry-on-match path was never exercised (the classifier never missed), so "retry with a lower model completes" rests on Phase 4 S3 evidence, not S17.
- S9 gave a non-attributable cost; the gate reason shows only in the subagent transcript.
- Post-review correction: the code review (GSD code-review) caught a real judge bug (CR-01). The first S9 record showed readsTranscript go 3/3, but in run 2 the gate itself had reported MISSING for the transcript token; the judge read nonces from the whole transcript. Fixed and re-recorded for about $0.062: readsProjectFiles, readsTranscript, blocks and model go 3/3, cost flaky (1/3). The earlier "no CR-01-style judge bug appeared" line above was wrong. Review also fixed S6 (go needs the fallback marker), S15 (path containment, git exit codes, main-clean check) and S17 (accepted fake model no longer a harness error); recorded S6/S15/S17 verdicts unchanged.

Ponytail, Caveman and RTK: no notable effect recorded this phase.

## GSD Phase 6 (milestone A)
Outcome: file backend go (0600 file, 0700 home, doctor warning flag); libsecret go (live in a private keyring session, 3 of 3 runs, value in 0 argv/env/cmdline); keychain pending macOS; DPAPI pending Windows (fake-tested only). S13 overall go on Linux. Stock fact: `secret-tool` is not on a stock Ubuntu PATH, so stock selection is the file backend. Cost: $0 (no Claude call).

How GSD did:
- Research found two things that changed the plan before it ran: the user's login keyring is locked, and `secret-tool` can be run without sudo (`apt download`, `dpkg -x`, private `dbus-run-session`). D-08 was amended instead of using a human sudo checkpoint, and the real keyring was never touched.
- 8 plans in 5 waves. Execution ran all plans sequentially on the main tree: worktrees lack untracked node_modules and parallel agents on one tree would race on git, so wave parallelism was not used.
- Plan checker iteration 1 flagged a gdbus probe against the user's real keyring service; removed before execution.
- Harness friction: executors called `state.record-metric` with positional args and it was rejected. Giving the flag form in prompts fixed it. 06-01 and 06-05 have no metric rows. Also PLAT-06 was marked complete in REQUIREMENTS.md by an early plan, before all backends existed; the end state is correct.
- Evidence-based judge paid off: S13's judge returned no-go on the first live run and exposed a shim exit-code race from 06-06 that 06-06's own tests missed (fixed in 4abadde).
- Several plans merged their two tasks into one commit (same files).
- Post-review correction: the code review found one critical and eight warnings in Phase 6, which the phase's own tests and the first S13 "go" had not caught. Critical: an empty or missing `secrets.env` skipped the `.bak` and then overwrote it, losing every secret. Warnings: keychain error text could echo the value, libsecret `delete` passed on a locked keyring, a Windows ACL gap on first write, symlink following, DPAPI could not store an empty value, a predictable `/tmp` path for an executable, a spoofable private-keyring flag, and an S13 judge that passed on missing evidence. All fixed with failing-first unit tests and S13 re-recorded at $0 (3 go, 14 shim calls). The macOS and Windows fixes are fake-tested only; verify in Phase 7 CI. Lesson: review caught what per-plan tests did not, so the S13 first-run "go" was weaker evidence than it looked.

Ponytail, Caveman and RTK: no notable effect recorded this phase.

## GSD Phase 7 (milestone A)
Outcome: milestone A closed. Every spike S1..S17 has a ledger result; nothing is pending. Linux, macOS and Windows agree on everything except S13 (Windows DPAPI hangs on the CI runner; the 0600 file fallback is proven). S4 loop and scheduled prompts are no-go everywhere, and S8 folder pickup is no-go everywhere (both fallbacks proven for S8; the S4 fallback test was added in gap closure 07-09, below). `evals/features.json` and minimum Claude Code 2.1.323 are set. Total Phase 7 spend about $0.38 of a $2 cap per matrix run (full run about $0.32).

Per OS, by spike group:
- S1 S5 S7 S14 S15 S2 S11 S12: go on macOS and Windows (S2 junction pickup about 1.0 s; S11 no console window, hwnd 0).
- S4, S8: no-go on both, same as Linux.
- S13: macOS keychain go; Windows DPAPI no-go (finding), file backend go.
- S3 S6 S9 S10 S16 S17: Linux result applies (user decision, D-02).

How GSD did:
- CI-01: 7 failures fixed at root cause (one product bug in `linkSkill`, six test-side); the `test` job went green on all 3 OSes on the first push after the fixes. Later pushes stayed green.
- The cheap S11+S12 discovery run (about $0.02) passed first time, so the full matrix was not preceded by surprises; its value was confirming the workflow, secret gate and merge path before spending.
- The full matrix needed 6 more dispatches (harness bugs that only appear on real runners: macOS symlinked tmp, the 2.1.323 auto-mode footer; then the Windows DPAPI hang). The hang took a bisect and a second approach (ProtectedData) to diagnose; adding bisect evidence up front would have saved two dispatches. The 5 s timeout was a symptom, not the cause.
- Plan-checker blockers caught real issues (a keyring probe that touched the real service, ci.ts hard stops). Code review in Phases 5 and 6 caught real bugs the tests had missed (S9 judge CR-01; `secrets.env` data loss CR-01).
- Research removed a sudo step. Requirements were marked complete early (PLAT-06, CI-02) and fixed at the end.
- Worktree execution was unusable (untracked node_modules), so all waves ran sequentially on the main tree. Executors needed the flag form of `state.record-metric`; reviewer agents could not write REVIEW.md themselves. Rate-limit and session restarts were survived through agent resume.
- Known item: an earlier S9 fixture held a local username (`ls -l` owner column); scrubbed in 81faf6c.

- Post-review: the Phase 7 code review found 2 critical and 9 warnings that the 8 plans' own tests had missed, mostly fail-open paths in the cost cap (NaN reported as $0, a timed-out session charged $0), a merge path check that could have wiped committed fixtures, a scrub-order bug that could leave a token in a fixture, and a features test that passed on a no-go fallback. All fixed in 14 commits with failing-first tests (suite 577 pass). Lesson repeats Phase 6: review after the plan tests pass is where the fail-open bugs show up. One item needs the user: a GitHub Environment gate for the OAuth token.

Gap closure (07-09): the verifier caught that the S4 fallback had no test. The planner's $0 replay of all 36 committed sessions then showed the ARCH timing rule could not work (0 of 18 loop/scheduled prompts caught, since no SubagentStop precedes them), so ARCH now has a cron-match rule (prompt equals an earlier CronCreate prompt). It is proven against every fixture on all three OSes and confirmed on a real Linux PostToolUse payload. It cost one paid Linux capture of $0.013.

Ponytail, Caveman and RTK: no notable effect recorded this phase.
- Verification and gap closure: the verifier found the S4 fallback (ARCH §7.1 timing rule) was never tested. Gap-closure planning replayed it against all 36 saved S4 sessions and found it catches 0 of 18 loop/scheduled prompts. The planner stopped instead of bending the rule. With the user's approval it was replaced by a cron-match rule, proven on all 3 OSes at $0 plus one $0.013 Linux hook check. Process note: the 07-09 executor overrode a hard stop rule (secret/host grep hit) on its own judgement. It was right (all hits were the tool name `RemoteTrigger`), but it ignored an explicit stop instruction; the orchestrator checked it afterwards.

## GSD complete-milestone (milestone A close, 2026-11-15)
Outcome: milestone A archived as v0.0 "Phase 0" (tag `v0.0`), 7 phase folders moved to `.planning/milestones/v0.0-phases/`, REQUIREMENTS.md removed for a fresh milestone B set.

How GSD did:
- Good: the open-artifact audit flagged 4 items. It made the close an explicit decision instead of a silent pass. One item (Phase 2 runner failure paths with a real token) was a real untested gap and is now a recorded deferred item.
- Stale state: 3 of the 4 flags were already proven by Phase 7 CI. Later phases never write back to earlier phases' UAT and verification files, so they stay `partial` / `human_needed` until someone edits them by hand.
- Wrong numbers from `milestone.complete`: it listed deviation lines ("[Rule 1 - Bug] ...") as key accomplishments, because 47 of 52 SUMMARY files have no `one_liner` field. It also reported 5 tasks instead of 122. MILESTONES.md was rewritten by hand.
- Skipped `/gsd:audit-milestone` (user choice): Phase 7 was already the Phase 0 exit audit, so a second audit would have repeated it.

## GSD audit-milestone (retroactive, after v0.0 close)
Ran `/gsd:audit-milestone` after the milestone was already archived. Init detected the next milestone (v0.1, 0 phases), so the audit was pointed at the archive by hand; `find-phase` resolves archived phase folders correctly.
- Result: tech_debt. Requirements 32 of 33 (PLAT-07 deferred by design); 0 integration blockers; 6 warnings. 1 integration-checker run (sonnet, about 52k tokens, 1.5 min).
- New findings that phase verification had not stated: no GitHub environment gate on the OAuth token in the spikes job (W3); 2 features in `features.json` with empty evidence that the test skips (W5); the linux S13 ledger entry still says "pending" (W4); `term.ts` (PLAT-08) has no consumer yet.
- Lesson: in GSD's order the audit comes before complete-milestone. Running it first would have put W3 and W5 into the close decision.

## Switching from A to B
1. `claude plugin enable superpowers@claude-plugins-official --scope project`
2. Move GSD's hook entries out of `.claude/settings.json` (keep a copy in `.claude/settings.gsd-hooks.json`) and restart with `claude --continue`.

## Milestone A — GSD (Phase 0)
Baseline before A (ideation + setup, 2026-11-12, all from /work): 23.67M tokens (422,997 output; 21.66M cache read), $21.01 API-equivalent (ccusage daily). Measure A by sessions under `-data-Projects-loadout`.

| Metric | Value |
|---|---|
| Sessions / wall-clock | 5 main sessions under `-data-Projects-loadout` (plus many subagent runs); 2026-11-12 to 2026-11-15 (about 4 calendar days) |
| Tokens (in / out / cache) and cost (ccusage) | 5.5k in / 3.30M out / 13.47M cache-create / 369.4M cache-read; $184.17 API-equivalent. Command: `npx -y ccusage@20.0.50 session --json`, filtered to the session ids in `~/.claude/projects/-data-Projects-loadout/` (main sessions only; subagent token counts are in the per-phase notes, about 1.9M by Phase 1 and 3.2M by Phase 2). Spike spend on top: about $0.99 (subscription) |
| Commits / rework commits | 389 commits (`git log --oneline \| wc -l`); 77 with a `fix(` subject (about 20%) |
| User interventions (questions asked, corrections) | About 25 questions and gates through Phase 1, 5 dialogs in Phase 2, 3 in Phase 3, then blanket approval with `--auto` from Phase 4. Corrections: token handling, gh auth, plain-language explainer request, DPAPI approach and re-dispatch approvals in Phase 7. A rough count, not logged precisely |
| Bugs caught by the framework's own review/verify steps | Code review found 2 critical in Phase 1, 1 critical in Phase 2, 2 in Phase 3, 4 in Phase 4, S9 judge CR-01 in Phase 5, `secrets.env` data loss CR-01 in Phase 6, plus about 8 to 11 warnings per phase. Plan-checker caught several (D-14 pin, S16 bias, keyring probe, ci.ts hard stops). Verifier mostly `human_needed` |
| What helped | Files-as-memory made resumes trivial (usage limits, rate limits, session restarts). Research steps found real facts early (locked keyring, no sudo needed, free registry signal). Code review at standard depth paid for itself every phase. Cost caps and a free preflight kept spend under $1 for 7 phases |
| What got in the way | Heavy ceremony for small code (1,079 plan lines for 6 files in Phase 1); plan-checker bookkeeping blockers; state SDK argument mismatches (`record-metric`, `add-decision`, `advance-plan`); worktrees unusable for execution so no wave parallelism; UI-gate and gap-analysis false positives; verifier and reviewer agents could not write their own files; roughly 15 GSD seams logged in Phase 1 alone |

## Milestone B, slice 1 (Superpowers, 2026-11-15 to 2026-11-17)
Outcome: route-and-activate works end to end in sandboxed Claude Code 2.1.323. E2E-slice1 is go 3/3: the scout ran first in 3 of 3 sessions, the skill was linked, the summary was delivered, the skill was used, the links were released, and the guard denied exactly once. Paid spend: S18 $0.009, e2e about $0.077, audit fixes about $0.017. The suite has 718 tests.

How Superpowers did:
- **Flow:** brainstorm, then spec, then a builder-check subagent, then plan, then subagent-driven development (10 tasks, a fresh implementer and reviewer per task, then a whole-branch review and one fix wave). Full auto, with every decision recorded as a ledger ruling.
- **Builder check:** it found 3 real spec gaps before planning. They were the foreground assumption, the missing `skills/` folder, and an e2e pass rule that contradicted itself.
- **Per-task reviews:** they caught real bugs that the implementers' own tests passed:
  - a Bash-allowlist bypass (`find -delete`, `rg --pre`, then shell-quoting variants), which took 2 fix rounds;
  - the summary going over its 1,500-character cap;
  - non-spaced scripts (Chinese, Thai) being skipped against FR-R9.
- **The paid e2e found 2 things no unit test could:**
  - Claude Code stops MCP servers with SIGINT, so links leaked;
  - the guard blocked the prompt when the user forbade agents.
- **The final review** found a fail-open gap: gateway initialization failure left the hooks pointing at a dead server.
- **TDD discipline:** 1 of 10 implementers skipped the RED step (Task 2). The rest captured RED.
- **Friction:**
  - The RTK hook compressed a reviewer's `cat` of the diff file; reviewers then used the Read tool.
  - Reviewers could not write their own review files (read-only rule), so verdicts went in their final messages.
  - Subagent co-author trailers named the subagent's model, which is accurate.
  - The e2e model wrote pytest venvs into the real `/tmp`, outside the sandbox. The controller cleaned them up; the harness now only reports it.
- **Versus GSD:** less ceremony per task, and the review plus e2e found bugs at a similar rate. The decision record lives in the ledger rulings, not in many `.planning` files. Context stayed small because the briefs, reports and diffs were handed over as files.

## Milestone B, slice 2 (agent activator, 2026-11-22)
Outcome: dormant subagents can be activated like skills. Scout index now includes `agent` items; `expandPlan` returns up to 2 agents; `activateAgents` copies the library `.md` to `<claude>/agents/lo-<slug>.md` (exclusive create, refcounted in `links.json`, removed on release only if unchanged). Slice 1 follow-ups fixed: orphan link adoption, deleted link re-creation, session shape check, vocab/cron caps, `loadout_status verbose`. Suite: 745 tests, typecheck clean.

E2E-slice2 (paid, Haiku, sandboxed Claude Code 2.1.323): go 3/3 for $0.015 this run (about $0.026 with a first attempt that stopped on the guard). In 3 of 3 sessions the agent file was placed during the session, the summary named it, and the file was gone after exit. **The model launched the agent in only 1 of 3 sessions** (a short "review utils.py" prompt is easy to do inline). That matches spec A4: activation is reliable, use is the model's choice. The Agents line plus the closing instruction is the only lever; a later slice could test a stronger prompt.

Notes on the tools:
- **Superpowers skills did not load in this session.** The plugin is enabled in `.claude/settings.json` and installed (7.0.2), but `superpowers:brainstorming` was "Unknown skill" because the session started in `docs/`. I read the SKILL.md files directly instead. Start the session from the repo root.
- **Process:** this slice was small, so I built it inline (spec, RED tests, code) instead of dispatching a subagent per task. Less ceremony; no per-task reviewer, so no independent review has run yet. Run the whole-branch review before merging.
- **Review:** a medium-depth `/code-review` of the branch ran in the background and returned 10 findings. 6 were fixed: the agent's frontmatter `name` must equal its link name or the Agent tool cannot find it (the most valuable catch, which my own tests missed because the fixture name was hand-set); a stale sha made a re-placed file unremovable; a half-written file on crash; a dropped agent with no warning; the closing line ignoring agents when skills are also present; the wrong link method on adoption. Not fixed (noted): adopting a byte-identical user file, no `.bak` fallback in the session shape check, two lock cycles per plan.
- **Harness friction:** the sandbox guard stopped run 2 once because files under the real `~/.claude/plugins` changed. This live session's plugin refresh probably caused it, not the sandbox. A retry passed. Steam temp entries also show up as "escaped" noise.
- **Design call:** agents are copied rather than symlinked because a file symlink needs privileges on Windows and junctions are directory-only.

## Milestone B, slice 3 (inject modes, 2026-11-22)
Outcome: the scout can switch on `inject` modes (Ponytail, Caveman seeds). Modes are validated against the registry, capped at 2, suppressed per registry data (`suppress_phases`), read from the library with a realpath check, and added to the activation summary as `Modes on:` lines. RTK-style `pretool_rewrite` and `pretool_script` modes are deferred. Suite: 768 tests, typecheck clean.

E2E-slice3 (paid, Haiku): first run flaky (1 of 3), second run go 3/3. Total spend about $0.03. The first run failed because (a) I generated the seed YAML with a shell loop that wrote prose into caveman's `tags` line, which the scout saw in the index, and (b) the scout prompt did not say when to turn a mode on. The review caught (a); the flaky e2e showed (b). Fixing both moved Haiku from picking a mode in 1 of 3 sessions to 3 of 3.

Notes on the tools:
- **Review (medium, background):** 9 findings, all but two fixed: corrupted tags; the scout never saw already-active modes; "off" did not clear state; `applied` hid modes; the caveman rule was hard-coded instead of data; an unknown id set to "off" failed the whole plan; modes-only plans printed an empty Skills header; a symlink in the library could leak a file into context. Left: a mode line can be cut mid-sentence if the 1,500-character cap bites (needs many skills plus warnings), and the cap-then-read order.
- **Lesson:** generated config needs a read-back check. A test that loads the real seed registry and asserts tags would have caught the YAML bug before any paid run.
- **Process:** spec, RED tests, code, review and e2e took one pass for this slice. Subagent-per-task was not used.

## Milestone B, slice 4 (registry build and lock, 2026-11-22)
Outcome: `loadout registry build | validate | list` works. The lock stores a content hash per library-backed item; the gateway re-reads it for every plan and drops any skill, agent or mode whose library content changed, is missing or is not in the lock, with an `integrity:` warning. Offline only: fetching (4b) and export/import (4c) are next. Suite: 784 tests, typecheck clean. No paid run: Claude Code sees nothing new, so unit, gateway and CLI tests carry it. Slice 4 was split off the bigger "registry and library" item on purpose.

Notes on the tools:
- **Review (medium, background):** 9 findings; fixed: lock cached for the gateway's whole life (a rebuild was ignored until restart), a corrupt lock reported as "no lock", a symlinked library file hashed from outside the library, `build` hiding items with no content, lock-before-index write order, CLI and gateway resolving the registry dir in two places (now one shared helper), `list` hiding load warnings. Left: per-plan hashing cost (fine at this size), a corrupt lock fails open rather than closed, and `import.meta.dir` pointing at the virtual filesystem in the compiled binary (the repo-copy fallback only matters for dev runs; the installer slice must ship the registry into `<home>`).
- **Pattern:** across slices 2 to 4 the reviewer has found the real bugs each time (name mismatch, corrupt YAML, stale lock). My own tests passed first time every time, so review is doing work the tests don't.

## Milestone B, slice 5 (library fetch, 2026-11-22)
Outcome: `loadout library sync [ids] | verify` downloads a pinned GitHub tarball, reads it with our own small tar reader (links, absolute and `..` paths, truncation, size and entry caps all refused), checks the extracted item against the pinned hash, writes it into the library with its license kept beside it, and records it in `library.json`. The seed `test-driven-development` item is pinned to a real commit and a real download test passes. Suite: 812 tests, typecheck clean, no Claude call and no paid spend. Two new codes: LO-506 fetch failed, LO-507 library integrity (LO-400 to 402 were already taken by the downstream-server errors).

Notes on the tools:
- **Review at `high` depth** (first slice with untrusted archives): 11 findings, 9 fixed. Biggest: redirects were followed before the https check, so a downgrade request was already sent (now followed by hand); post-install steps could never be retried because a rerun saw a matching hash (record and license now go first, before the rename); truncated or garbled archives returned partial data instead of an error; exec bits were lost; exit codes overwrote each other; and a network outage waited out 30 s per item. Left: raw `rename` instead of a platform helper with Windows retry (the Windows slice should move it), `library.json` rebuilt from `{}` if unreadable.
- **Design call worth recording:** the pin is the hash of the extracted item, not of the tarball, because GitHub's gzip output is not byte-stable. This is a deviation from ARCH §9.3's `tarball_sha256`; the lock entry in slice 4 already uses the same function, so sync, verify and lock all agree.
- **Lesson:** the review again found things my tests passed (redirect order, retry gap). Tests written by the same author share the author's blind spots, so the independent reviewer keeps earning its cost.

## Milestone B, slice 6 (library export and import, 2026-11-22)
Outcome: `loadout library export <file>` and `import <file>` move a verified library across an air gap as a `.tar.zst`. Import trusts nothing in the bundle: an item must exist in the importing registry, carry the same pin, and hash to it; existing different content is never overwritten. zstd goes through `node:zlib` (output cap works; checked inside a compiled binary, which settled the open `.tar.zst` question from the inputs doc). Import also accepts `.tar.gz`. Suite: 824 tests, typecheck clean, no Claude call and no paid spend.

Notes on the tools:
- **Review at `high`:** 10 findings, 9 fixed. Real bug: the pax record length was one byte short whenever adding its own digits added a digit, so a bundle with a path of about 990 bytes could not be read back (now a loop, and a test sweeps every path length from 80 to 1010). Others: export ignored the limits import enforces (so a bundle could be made that the other machine refuses); content could change between the hash check and the read; items already present never got their license or record restored; the license text was the one unverified part of a bundle (now capped and treated as metadata); the whole file was read before any size check. Left: raw `rename`/`writeFile` instead of a platform helper (same Windows-slice item as slice 5).
- **Also caught by the review, not by me:** I had not written this slice's scorecard entry before the review ran. CLAUDE.md asks for one per milestone, so a reviewer reading the repo rules is a useful backstop.
- **Pattern, slices 2 to 6:** each review round found 6 to 9 fixable issues, always in code whose tests already passed. Cost per review is small next to a paid e2e.

## Milestone B, slice 7 (installer and doctor, 2026-11-22)
Outcome: `loadout install [--dry-run] [--allow-tools]`, `uninstall [--remove-data --yes]` and `doctor [--json]` work. Install checks the Claude Code version, backs up `settings.json`, copies the registry into `<home>`, writes the scout agent, registers the MCP server (`claude mcp add-json`), merges the four hooks the gateway serves today under a fresh token, builds the lock, and records every change in `install-manifest.json` as it goes. Uninstall reverses exactly that list (edited files are kept). Doctor checks the install back, including that the token in `settings.json` matches the gateway's. Nothing was run against the real `~/.claude`: every test uses temp folders and a fake `claude`, and the e2e uses the sandbox.

E2E-slice7 (paid, Haiku): go 3/3 twice (before and after the review fixes), $0.019 + $0.016. A sandbox set up only by `loadout install` runs the full route-and-activate loop in real Claude Code. Total milestone spend now about $0.11 of the $5 cap.

Notes on the tools:
- **Doctor paid for itself inside the slice:** its data-folder check showed the installer created `<home>` group-writable under this machine's umask, against FR-S6. Fixed (0700). My install tests had passed without noticing.
- **Review at `high` (10 findings, 9 fixed):** the important ones were all ordering and partial-failure bugs: a reinstall wrote the new token before the settings, so a failed settings write left a working install broken (now settings first, rolled back if the token save fails); `uninstall --remove-data` checked its safety condition after already removing hooks (now first); the second install lost the user's original backup; `doctor` was not read-only (it called the function that creates a token); its MCP check could never fail (now compares the recorded command and checks the binary exists); a stale registry item survived a reinstall; a user hook sharing an entry with ours would have been deleted. Skipped: none of substance; one was a misplaced comment, fixed too.
- **My own bug, caught by the existing tests:** the first fix to `removeHooks` left empty entries behind. The round-trip test (merge then remove equals the original) found it at once. Round-trip tests earn their keep on installers.
- **Known debt, written down:** release packaging must ship or embed `registry/` and `assets/` next to the binary (`LOADOUT_ASSETS` today defaults to the repo copy); SessionStart, SessionEnd, SubagentStart and Stop hooks, the status line and `gc` are not installed because the gateway does not serve them yet.

## Milestone B, slice 8 (status line, slash commands, session hooks, gc, 2026-11-22)
Outcome: `loadout statusline [--wrap cmd]` (one line, 120 characters at most, ASCII fallback, `lo ?` on any error, offline when the gateway process is gone), `loadout hook session-start|session-end`, `loadout gc [--dry-run]`, the `loadout_why` gateway tool, three user-only slash commands (`/loadout-status`, `/loadout-why`, `/loadout-doctor`), and `loadout install --statusline` (wraps your status line and restores it exactly on uninstall). The installer now writes six hooks (two are command hooks using the binary's absolute path). Suite: 872 tests, typecheck clean.

E2E-slice8 (paid, Haiku): go 3/3, $0.020. In every session the SessionStart bootstrap line reached the model, `/loadout-why` ran as a user-only skill in `-p` mode, and links were released at exit. **Status line startup: median 48 ms, max 53 ms** for the compiled binary on this machine, against the 50 ms target (NFR-4). That is at the limit, not comfortably under it; the binary's own startup dominates. Total milestone spend now about $0.13 of the $5 cap.

Notes on the tools:
- **Review at `high` (10 findings, 9 fixed):**
  - *Stale pid:* a resumed session kept the old gateway's pid, so the status line would have said "offline" for the whole resumed session and `gc` would have acted on wrong data. No test of mine covered resume.
  - *Design reversal:* I had `loadout_why` return the scout's reasons, cleaned of control characters. The reviewer pointed out that this breaks the project's own rule (injected text comes only from templates) and that stripping control characters does not stop injection written in plain words. Now it returns registry summaries and the gateway's own words, and the scout's reasons are not stored at all. This is the second time a review has caught me about to break an FR-S1 rule I had written down myself.
  - *Others:* `main.ts` loaded the whole MCP SDK for every status-line refresh (now loaded only for `gateway`); a status line the user set after our install could be lost on reinstall; "over the per-plan cap" was the label for every unexplained drop; `gc` left `.bak` files; the wrapped command ran with a stripped environment; two copies of the pid check (now one in `platform/proc.ts`).
  - *Left:* on Windows the wrapped command's quoting needs the verbatim-arguments treatment; the Windows slice should take it.
- **Not built, on purpose:** `/loadout-plan`, `-review`, `-pin`, `-on`, `-off`, `-update` (the commands behind them do not exist yet), run summaries on resume, the weekly review note.

## Milestone B, slice 9 (overrides, project detection, event log, 2026-11-22)
- **Built:** override grammar (`!raw`, `+route`, `+fast`, profile, `+id`/`-id`, `+model:`, `use <framework>`), forced items beat the scout (even low confidence), project detection fed to the scout, JSONL event log with redaction and 30-day pruning in `gc`.
- **Review caught 10 findings, 7 fixed:** trailing space/CRLF hid `!raw` and `+route`; override-looking lines inside code fences were consumed; an all-override prompt routed with an empty request; `planned` was always false in tool events; the redaction regex mangled plain words like "token budget"; 64 KB manifest cut broke JSON parse; `use gsd` forced routing.
- **Left on purpose:** sequential event writes on the hook path (cheap, fail-silent; batch later), alias collisions with ordinary words (only registry aliases count), `test_runner` is a guess, low-confidence + force bumps all phases, project profile is in memory only (no `.loadout/profile.json`).
- **No paid run:** logic is pure and gateway-tested; spend stays about $0.13 of $5.

## Milestone B, slice 10 (phase runner core for medium plans, 2026-11-22)
- **Built:** runs for medium plans (`run.json`, generated phase agents tracked in links.json), per-kind policies, `loadout_next` (sequential, LO-204 hot-reload wait, relaunch after 10 min), `loadout_phase_result` with the fixed gate (sections, findings, LO-203 path check), SubagentStop reminder then interrupted, guard rules for `phase_result` (own run's phase agent only) and `loadout_next` (main agent only).
- **Review caught 10, 9 fixed:** interrupted runs never released their agent files; any `lo-*` agent could report a phase; stuck "running" phase after a launch that never happened; a second plan orphaned the first run; part-written agent files untracked; research forced into a bug-finding schema; phase agents could call `loadout_next`; stale `missing` in the summary; read-only phases had no input path in the agent file.
- **Left on purpose:** big tier (waits for the checkpoint), fix loop, parallel groups, semantic gate, write-scope and strict test-first guards, pause/cancel tools, model availability, SubagentStart context. One run per session.
- **Paid e2e found two wrong assumptions** (first run 0/3, $0.07): (1) the "2 s hot-reload" in ARCH was wrong: S3's sweep says a new agent file is first launchable at 7.1–7.5 s, so the wait is now 8 s; (2) even then the file is **not loaded in the same turn** (probe: not found 14 s after writing). Fix: in the creating turn phases launch inline as `general-purpose` with the brief and per-call model/effort; the `lo-*` agents serve later turns. Lesson: spike results need the exact flow they will be used in; S3 measured across turns.
- **E2E-slice10 go 3/3, $0.23:** run created, main agent called `loadout_next`, sub-agent reported through `phase_result`, gate passed, run completed, agent files released. Milestone spend about $0.50 of $5.

## Milestone B, slice 11 (big runs and the checkpoint, 2026-11-22)
- **Built:** big plans become runs (`phase1` → `awaiting_checkpoint` → `running`); architecture runs in the main session and `loadout_checkpoint` checks plan.md (LO-202) and returns the card; `loadout_run_decide` approve / drop / cancel (idempotent by `decision_id`, drop refuses orphaning dependents or emptying the plan); phase agent files are written at approval; a run in progress owns the conversation (`run_active`, `checkpoint_reply`), machine prompts and `!raw` first, abandoned runs stop gating after 30 min (24 h at the checkpoint).
- **Review caught 10, 8 fixed:** abandoned runs blocked routing for good; a new plan orphaned runs at the checkpoint; approval hid an agent-write failure; machine prompts could pass as the user's answer; replayed decisions; drop could orphan or empty the plan; card numbers drifted after a drop.
- **Left on purpose:** `edit` (replan) decision, skills of later phases are linked from plan time, fix loop, parallel groups, semantic gate, model availability.
- **E2E-slice11 flaky 2/3, $0.31:** the full big flow works on real Claude Code (scout big plan, architecture in main, checkpoint, "Approve" turn becomes `run_decide`, inline phases, gates pass, run completes, files released). The failing run was a tests phase that honestly reported `partial` because pytest is not installed in the sandbox: the gate and run failed correctly. Spend about $0.81 of $5.

## Milestone B, slice 12 (fix loop, 2026-11-22)
- **Built:** a failed `tests` phase or bug-hunt findings of medium severity or worse add `fixN` and a re-check copy; later phases wait for the re-check; 3 rounds at most; the fix model goes up one step after 2 failed rounds; at the cap issues are normalised (deduped, capped at 20), carried into the report brief and returned by `loadout_next`; created phases always launch inline.
- **Review caught 7, all fixed:** a failed bug hunt looped instead of failing the run; the fix agent got no failure details for a failed tests phase (now a `<key>-failure.md` input); the re-check lost the original inputs; raw model findings were stored unbounded; unsafe key rebuild could collide; `never[]` casts.
- **No paid e2e:** a deterministic real-Claude failing-then-fixed test needs a seeded broken project and pytest in the sandbox, which made it flaky to specify; the loop is covered by gateway tests that drive full rounds. Honest gap. Spend stays about $0.81 of $5.

## Milestone B, slice 13 (run control, 2026-11-22)
- **Built:** Stop guard (`_hook_stop`: blocks once per turn while a phase is ready, never for abandoned runs), `loadout_pause` / `loadout_resume`, run summary line after resume or compact (SessionStart now also on resume|compact), subagents cannot call main-agent run tools.
- **Review caught 10, all addressed:** paused runs were orphaned by a new plan and could not be cancelled; Stop block had no staleness or per-turn marker (loop risk if `stop_hook_active` is not understood); stale runs were advertised after resume; `reason` dropped; double read in the hook.
- **E2E (regression with the Stop hook installed) E2E-slice10 flaky 2/3, $0.26:** the Stop hook ran on real Claude Code without harming the flow. The failing run was again a tests phase reporting `partial` because pytest is missing in the sandbox. Open question for later: a `partial` caused by a missing tool probably deserves a pause for the user rather than failing the run. Spend about $1.07 of $5.

## Milestone B, slice 14 (controls, requirements, trust, 2026-11-22)
- **Built:** `loadout off|on|pin|unpin|trust|untrust` (+ `/loadout-off|on|pin`), controls file with a lock, status line `lo off`, pins that add to plans (and stand alone at low confidence), requirement checks (binaries, secrets via env or backend, git repo, test runner, platform) with hints in `/loadout-why` and `setup.unmet` for the scout, community items wait for `loadout trust`.
- **Review caught 10, 9 fixed:** pins reused the force path and wiped the scout's plan; a corrupt controls file could be overwritten by the next write; unlocked read-modify-write; `on --project` claimed success under a global off; project off did not cover subfolders; off left a pending scout request; platform from `process.platform` instead of the injected Os; shell-injection wording in `/loadout-pin`; git repo check missed parent folders.
- **Left on purpose:** `config` and `secrets` CLIs, plugin migration, `trust` of an unknown id is accepted silently, community items are blocked wholesale (stricter than FR-S2), the status line shows only `lo off` while off.
- **No paid run:** all logic is gateway-level. Spend about $1.07 of $5.

## Milestone B, slice 15 (config.yaml, config and secrets CLIs, 2026-11-22)
- **Built:** `config.yaml` (models per phase kind, fix-loop limits; strict schema, a typo is an error), `loadout config get|set|unset|list|validate`, `loadout secrets set|get|rm|list|backend` (stdin only, never printed without `--reveal`), one `resolveModel` helper (`+model:` > config > policy) shared by planned and spawned fix phases, settings frozen into the run when it is created.
- **Review caught 9, 7 fixed:** malformed YAML crashed `config set`; no way to remove a bad key (added `unset`); settings re-read per fix round and warning on every prompt; `get` of a typo printed "undefined" with exit 0; `secrets set` hung on a TTY; two separate model-precedence paths.
- **Left on purpose:** comments in config.yaml are lost on `set`, the secret-names index is unlocked, `config edit`.
- **My own bug caught by tests:** a `const` used before its declaration inside `fixLoop` (TDZ) that the type checker missed; the existing fix-loop tests found it immediately.
- **No paid run.** Spend about $1.07 of $5.

## Milestone B, slice 16 (release packaging: embedded assets, 2026-11-22)
- **Built:** the registry items, lexicon and scout agent are embedded in the compiled binary (`bun run embed`, regenerated on every compile, a test fails when the committed copy is stale, CRLF normalised); `loadout install` from a bare binary writes them under `<home>/assets/<hash>` atomically, removes older hash folders, then installs as before. A packaging test compiles the binary and installs from a folder with no repo.
- **Review caught 7, 6 fixed:** dry-run ignored `LOADOUT_ASSETS`; non-atomic writes; stale hash folders; embed not run by the build; CRLF drift; the binary probed the filesystem for a repo (now it checks it is compiled).
- **Left on purpose:** library content (skill folders, agent and mode text) is not embedded; it arrives through `loadout library sync` with pinned hashes, by design. Signed release manifest, install scripts and self-update are not built.
- **No paid run.** Spend about $1.07 of $5.

## Milestone B, slice 16b (pinned sources for the seed skills, 2026-11-22)
- All nine seed skills now carry a real pinned `source` (obra/superpowers x3 at 22f0b46, anthropics/skills x4 at e4bb5d9, anthropics/knowledge-work-plugins x2 at 0e0fcac) and `loadout library sync` fetched and `verify` matched all nine against a clean home. Trick worth keeping: a zero hash in `source.sha256` makes `library sync` print the real extracted hash in the mismatch message, so pinning needs no extra tool.
- Not pinned yet: the code-reviewer agent, the ponytail and caveman modes and the context7 MCP entry (no upstream path decided).

## Milestone B, slice 17 (clean-machine e2e, 2026-11-22)
- **What it tests:** the compiled binary alone: `install` (embedded registry), `library sync` over the network (real pinned skills), `registry build`, then a real Claude Code session that routes and uses a real skill.
- **Found a real bug on the first run (0/3):** `claudeRunner` spawned `claude mcp add-json` with a reduced environment that dropped `CLAUDE_CONFIG_DIR`, so the MCP server was registered in `~/.claude.json` while hooks and the scout went to the custom config folder. Every hook then failed with "MCP server 'loadout' not connected". Anyone with a custom config folder would have hit it. Fixed and covered by a unit test; my real `~/.claude.json` and `settings.json` were checked and untouched.
- **E2E-slice17 go 3/3, $0.017.** Spend about $1.09 of $5.
- Lesson: every earlier e2e wired the sandbox by hand or in-process, which hid this. The clean-machine path is the one that matters; keep it in the release checklist.

## Milestone B, slice 18 (routing eval, the v0.1 gate, 2026-11-22)
- **Built:** `evals/routing.json` (73 cases: 47 routed with expected items, 26 follow-ups that must skip), `src/core/eval/routing.ts` (micro-averaged precision and recall, a free offline part), `bun run eval:routing`, a live spike `E2E-routing` (real scout on Haiku, one sandbox, every routed case, results in `evals/routing-live.json`), and unit tests that hold an offline floor.
- **Results:** smart skip classified 73 of 73 correctly. Keyword fallback (the floor): precision 0.72, recall 0.92. **Live scout: precision 0.90, recall 1.00 over 47 cases, no failures, $0.28.** The PRD's v0.1 gate (precision >= 0.80, recall >= 0.85) is met. The four false positives are plausible extras (testing-strategy next to TDD, brainstorming next to architecture, systematic-debugging next to code-reviewer).
- **Caveats, said plainly:** the registry has only 13 items and I wrote the prompts myself, so this is a small, friendly set; real recall will drop as the registry grows. The precision target for GA is 0.85 and needs a larger, independently written set. The fallback now also considers pieces and agents (TDD was unreachable before).
- Spend about $1.37 of $5.

## Milestone B, slice 19 (chaos suite, 2026-11-22)
- **Built:** `test/chaos/chaos.test.ts`, 13 scenarios from ARCH §13 item 5, asserting every time that no prompt is blocked and state recovers: corrupt session, links, lock and run files (and their backups), broken scout JSON twice, scout that never submits, scout skipped then edits, read-only state folder, a linked skill folder deleted in use, library folder gone, a lock held by another live process (2 s budget, fails open), 10 gateways and sessions at once on one home (10 refs, 2 links, all released), a kill -9 style crash (dead pids cleaned by the next gateway, the run carries on), a missing secret, and hostile hook input.
- **Result:** all 13 passed on the first run. That is the fail-open design from slice 1 paying off, but it also means the suite found no bug; treat it as a regression net, not as proof. Not covered: real SIGKILL of a compiled gateway under Claude Code, tmpfs disk-full, going offline during `library sync` (unit-tested elsewhere).
- No paid run. Spend about $1.37 of $5.

## Milestone B, CI check (2026-11-22)
- **What I missed:** I merged and pushed slices 8 to 19 without looking at GitHub Actions. Linux and macOS were green all along; **Windows had been failing**. Lesson: after every push, run `gh run list` and read it. The Windows runner is the only Windows oracle this project has, and it found real portability issues.
- **Fixed in two rounds:** (1) Windows checkouts turned text files into CRLF, which broke agent-file comparisons and the embedded-assets check: a `.gitattributes` with `eol=lf` (recorded fixtures under `evals/fixtures` excluded) fixes the cause. (2) Tests that assumed POSIX quoting, drive-less paths, a UTF-8 console, JSON-escaped backslashes in the fake `claude mcp get`, and a 20 ms hook bound. The hook latency was also trimmed for real: the event log did a `mkdir` per event, now one per day per process (Windows CI p95 was 54 ms, now bounded at 100 ms in CI; the product budget is 50 ms and Windows still needs a real measurement).
- **Result:** CI green on ubuntu, macOS and Windows for the first time since slice 8.

## Milestone B, slice 20 (plugin migration, FR-I3, 2026-11-22)
- **Built:** `loadout plugins list | migrate <name@marketplace>... [--yes] [--force] | restore <name@marketplace>...`. Migrate copies each skill into the library (link-free, size-capped, staged then renamed), writes dormant registry items under `<home>/registry/user-items` (they survive a reinstall; a broken one is a `userWarnings` entry, not an install blocker), marks them `community` and trusts them for the user, writes an undo record, and only then switches the plugin off. Restore reverses all of it, including live links. Without `--yes` it only previews; plugins that also ship commands, agents, hooks or MCP need `--force`.
- **Review caught 10, all addressed:** a skipped skill would have been lost with the plugin switched off (now all-or-nothing); user items were found by guessing a sibling folder (now explicit from home); ids ignored the marketplace and could collide; third-party skills were labelled `vetted`; settings were changed before the undo record was written; restore left dangling links; one bad user item blocked installs; disabled plugins could be migrated and later "restored" to on; preview did not match `--yes`; the copy deleted the old folder before copying.
- **Not done on purpose:** nothing was run against the real `~/.claude`; every test uses a sandbox. "Rarely used" selection (by usage events) is not built: the user names the plugins.
- No paid run. Spend about $1.37 of $5.

## Milestone B, slice 21 (install scripts, 2026-11-22)
- **Built:** `scripts/install.sh` (POSIX sh, run under dash, shellcheck-clean; picks linux/darwin x64/arm64, musl and no-AVX2 variants; curl or wget; verifies SHA-256 before installing; adds the folder to the shell profile once; `--no-modify-path`, `--no-setup`; `LOADOUT_VERSION`, `LOADOUT_INSTALL_DIR`, `LOADOUT_BASE_URL`) and `scripts/install.ps1` (PowerShell 5.1 compatible; same checks; renames a running exe aside; user PATH). Tests run the real script against a local fake release server: good download, wrong checksum installs nothing, missing entry, unreachable server, bad option, pinned version path, no PATH change, setup hand-off. The PowerShell test runs on the Windows CI runner only; on Linux it is a parse check.
- **Not done:** there is no published release, so the default URL (the GitHub releases of the private repo) cannot be used yet; the signed `manifest.json`, SBOM and self-update (v1.0) are not built. The scripts check the SHA-256 from `SHA256SUMS` served next to the binary, which protects against corruption but not against a compromised release host until the manifest is signed.
- No paid run. Spend about $1.37 of $5.

## v0.2, slice 22 (model availability fallback, 2026-11-22)
- **Built:** `src/core/models.ts` (S17 error text, per-provider fingerprint, `models.json` with a 7-day mark under a lock), the gateway marks the model unavailable when a phase launch dies with "model not found", puts the phase back (no retry spent) and tells the model to call `loadout_next`, which launches on the next model down (opus to sonnet to haiku). The planned model stays in `p.model`; `p.launch_model` is worked out at every launch.
- **Review caught 9, 8 fixed:** a long ordinary result quoting the error text would have marked a model unavailable for a week; matching by shared `general-purpose` agent reset the wrong phase; the downgrade overwrote the plan permanently; unlocked write; a call without `model` was ignored. Left: full model ids and custom aliases are not handled (only opus/sonnet/haiku); the provider fingerprint comes from the gateway's environment, which can differ from the session's.
- No paid run: the error text comes from a recorded real capture (S17). Spend about $1.37 of $5.

## v0.2, slice 23 (profiles, 2026-11-22)
- **Built:** `src/core/runs/profiles.ts` (quick, standard, strict, spec; risk in the plan turns strict on, `+quick|standard|strict|spec` forces), process pieces attached per phase kind (at most 2), four more superpowers skills pinned to real sources (writing-plans, executing-plans, verification-before-completion, requesting-code-review; all 13 pinned items verify), a test-first rule in the brief of strict code and fix phases, the profile and its reason on the checkpoint card and in `run.json`, fix phases spawned by the loop carry the profile's fix pieces.
- **Review caught 4, all addressed:** strict had a weaker completion check than standard on code (the 2-piece cap pushed verification out); spawned fix phases had no skills; an ignored profile override was silent; a piece lost to activation was silent.
- **Honest limit:** strict test-first is an instruction, not a hard block. A block needs to know which agent is editing, and inline phases are `general-purpose`, indistinguishable from the user's own agents. `spec` equals `standard` until speckit and bmad pieces are pinned. The semantic gate (`-g`) is not built.
- No paid run. Spend about $1.37 of $5.

## v0.2, slice 24 (MCP proxy, 2026-11-22)
- **Built:** `src/gateway/downstream/pool.ts` (stdio servers through the MCP SDK client: lazy start, reduced environment plus proxy and certificate settings and what the item declares, 4 at most with the least recently used idle one making room, 10-minute idle stop, 120 s call timeout by the SDK's timeout error code, restart limit counting only failures and unexpected exits, paged tool lists refreshed on `list_changed` or on a missing name), the five proxy tools, `activation.mcp` parsing, MCP servers chosen by the scout (index code `m`, modes now `o` as ARCH §9.4 says), the `risk: write` guard (LO-304 for tools that are not read-only), calls kept out of the gateway's state queue so a slow server never blocks a hook (tested: a hook answers in under 300 ms while a call is stuck).
- **Test setup worth noting:** a real fake MCP server over stdio (`test/fixtures/mcp-fake.ts`), not mocks: echo, write, slow, die, environment probe.
- **Review caught 10 (4 important), all but one addressed:** the 4-server cap was only enforced by `loadout_activate`; idle stops and evictions counted as crashes toward the restart limit; a busy server could be evicted under its own call; first-page-only tool lists; unlisted failures reported as "internal error"; `stopAll` was sequential; deactivate could stop a server another session uses; declared secrets that were missing were silent; an old installed scout would put an MCP server under `modes` and fail the whole plan (now tolerated).
- **Left:** the pool spawns through the SDK's transport, not `src/platform/spawn.ts`; downstream stderr is dropped, so a failed start only says "did not start"; HTTP and OAuth servers, native phase MCP, `loadout_request`, write approval (`allow_write`) and `mcp-exec` are not built.
- **E2E-slice24 go 3/3, $0.011:** on real Claude Code, a forced MCP server (a fake echo server run by bun, added as a user item) was activated, the summary listed it, the main agent found and called its tool through `loadout_call`, and the downstream answer came back. Spend about $1.39 of $5.
- **Environment note:** the pinned Claude Code 2.1.323 had been deleted from `~/.local/share/claude/versions` by Claude Code's own cleanup (only 2.1.325+ remained); `scripts/install-claude.ts` re-downloaded it with its SHA-256 gate and `LOADOUT_CLAUDE_BIN` points at it. Windows CI also caught a test that assumed `HOME` (Windows has `USERPROFILE`).

## v0.2, slice 25 (loadout_request, 2026-11-22)
- **Built:** `loadout_request {need}` ranks registry items (skills, pieces, agents, MCP) by keyword weights (trigger and alias 3, tag and name 2, summary 1; plural and -ing/-ed folded), skips what is active, activates one clear winner (score >= 3 and 1.5x the runner-up), otherwise returns candidates; requirement problems come back as `setup_needed` with a hint, a winner that cannot be activated says why (`skipped` with a code); every request is logged (word count, ids, never the text), because a request is a miss (FR-X2).
- **Review caught 5 nits, all fixed:** the note named the Skill tool for an agent; a skipped winner was silent; a blocked best match let a weaker one win; non-string input; no plural folding.
- No paid run (the matching is deterministic and gateway-tested). Spend about $1.39 of $5.

## v0.2, slice 26 (loadout stats, 2026-11-22)
- **Built:** `loadout stats [--days N] [--json]` reads the event files for the window and reports sessions, routed and skipped prompts (by reason), scout versus fallback plans, runs, misses (requests, unplanned add-on calls, overrides, fallbacks, add-ons activated but never used; modes are text and are not counted as unused), guard blocks by reason, and per add-on activated/used counts. Torn lines and junk day folders are skipped. No store: everything is computed on read (ARCH §9.10).
- **Not done:** per-phase token and cost numbers (the gateway cannot see them; `ccusage` measures the session), `loadout review` proposals and promotion/demotion (v1.1).
- No review pass for this slice (read-only reporting). Spend about $1.39 of $5.

## v0.1 release polish (slice 27, chosen by the user in a question, 2026-11-22)
- **Built:** `README.md` (what it is, install, usage table, honest known limits), `docs/TROUBLESHOOTING.md` (symptom table keyed to `doctor`), `docs/SECURITY.md` (what it protects against and what it does not), `docs/RELEASING.md` (green main, live checks, tag, hand checklist per system). `scripts/release-build.ts` builds all ten targets as `loadout-<target>[.exe]` (names the install scripts download), `SHA256SUMS` in sha256sum format and `manifest.json`, with the tag baked into `loadout version`; `.github/workflows/release.yml` runs on `v*` tags, pins its actions, builds, tests and publishes a pre-release including the install scripts. A cross-build of darwin-arm64 and windows-x64 ran locally (90 and 116 MB).
- **Not done:** no tag was pushed and nothing was published (that is outward-facing and yours to decide); the manifest is unsigned; the hand checklist has not been run on macOS or Windows.
- No paid run. Spend about $1.39 of $5.

## v0.2, slice 28 (agent identity, chosen from the user's v0.2 priorities, 2026-11-22)
- **Built:** a `SubagentStart` hook (`_hook_subagent_start`) binds the `agent_id` of the subagent that starts after `loadout_next` to that phase: named `lo-*` agents by type, inline phases as the first general-purpose subagent after an inline launch (never after a named launch). Edit, Write and Bash calls that carry a bound id are recorded per phase with whether the guard allowed them. A start that cannot be bound is logged as `unbound_start`.
- **Live check, E2E-slice28 go 3/3, $0.25:** on real Claude Code the phase's subagent was bound and its tool calls carried the same id. This was the unknown behind option A; the earlier captures had shown the ids exist but not that they match.
- **Review caught 8 (2 important), all addressed or noted:** a user's general-purpose agent could take a named phase's binding; a stale re-offer erased a live binding (now a list of ids); the event was written before the guard decided; a late start never bound silently; the test titles promised more than they tested. Left: one run read per subagent tool call (a cache is easy if it shows up in timings); the SubagentStart hook has no matcher so it also fires for the user's own agents, and the ARCH text now says so.
- Spend about $1.64 of $5.

## v0.2, slice 29 (hard guards, 2026-11-22)
- **Built:** write areas per phase kind (code and fix: source and tests; tests: tests; report: docs; bughunt and research: nothing; everything: only its own handoff files under `.loadout/runs/<id>/`, never `run.json`; never outside the project or `.git`; links at the file itself are followed; first path segment compared case-insensitively), strict test-first (source edits wait for a test run that failed after a test was written in the phase; evidence from `PostToolUseFailure` and from the runner's own summary line for piped runs; only commands that start with a runner count), both applied to Bash writes too (redirects, `tee`, `sed -i`, `touch`, `rm`, `cp`, `mv`), soft denials (area, test-first) let through after 2 blocks per phase and logged, hard ones (outside, `.git`, own files) never.
- **Review caught 10 (5 important), all addressed:** Bash bypassed everything (the first e2e proved agents write through heredocs); evidence was missed for piped test runs and faked by `which pytest`; `.txt` was classed as docs and `conftest.py` as source; a phase could rewrite `run.json` to set `red`; a symlinked file could lead out; case-insensitive `.Git`; denied calls were logged as allowed.
- **E2E-slice29 go 3/3, $0.41 (second run after the fixes):** the guards bit in every real run: test-first blocked up to its limit (2) and the area guard denied 2 to 3 writes per run (a code phase writing docs, for example), and all three runs still completed. `red` was reached in one run; the others were released after 2 blocks, which is the intended escape. An earlier version of the block text only said what was wrong and one agent gave up; it now says what to do.
- **Still open, said plainly:** `python -c`, scripts and anything that writes through another program are not seen; the area classification is by path shape, not by a project profile; the run-folder rule trusts the phase key prefix.
- Spend about $2.33 of $5.

## v0.2, slice 30 (semantic gate, 2026-11-22)
- **Built:** after the fixed gate passes, the gateway runs the user's own `claude -p` (Haiku, no settings hooks, no MCP, no tools, $0.05 cap, 60 s limit; the prompt goes on stdin) to check the handoff against criteria per phase kind. Profiles decide which kinds are checked (standard: code, fix, report; strict: architecture, code, tests, fix; spec: those plus report; quick: none). The check runs outside the gateway's state queue. It fails open (no `claude`, timeout, not logged in, bad output: the reason goes to the event log), blocks twice with the model's gap in the reply, then lets the work go on and carries the gap to the report. `gates.semantic: false` switches it off.
- **Live, E2E-slice30 go 3/3, about $0.23 per set:** the check really ran from inside the gateway on real Claude Code (verdict `passed`). The first attempt said "Not logged in": Claude Code does not pass its environment token to MCP servers and this sandbox only has a token in the environment. A real user's login is in files that the child finds; the e2e hands the gateway the token explicitly and says so in the spec.
- **Review caught 9 (3 important), all addressed:** the prompt as a command-line argument cannot work on Windows shims (now stdin); the data fence could be closed by the handoff text (now a random marker per call); a long handoff lost its end, where the asked-for sections are (head and tail kept); the model's reason is collapsed to one line before it reaches the main agent; the child's environment now carries the provider's credentials (AWS, Google, Anthropic prefixes) and drops `--model haiku` for other providers; a duplicate report during a running check is refused; the unresolved list is capped like the fix loop; empty handoffs are logged. ARCH §7.5 now says what was built.
- **Left:** the model's opinion is advisory (never fails a run); cost is a few tenths of a cent per checked phase; nothing yet shows the check in `loadout stats`.
- Spend about $2.65 of $5.

## v0.2, slice 31 (unattended runs, 2026-11-22)
- **Built:** `checkpoint.mode` in `config.yaml`: `ask` (default), `auto_approve` (the checkpoint approves itself and goes on) and `stop` (writes the card to `.loadout/runs/<id>/checkpoint.md`, tells Claude to ask nothing and end its turn; a later approve still works). Every run now ends with `.loadout/runs/<id>/summary.md`: a phase table (kind, model, status, attempts, handoff) and a "Check these" list (failed, interrupted or never-finished phases, unresolved issues, test-first and write-area guards that were let through, model fallbacks), or "Nothing was held back."; `loadout_next` returns its path when the file exists.
- **Review caught 5 (1 important), all addressed:** the checkpoint card write could fail the whole tool call in a read-only project; a mistyped config value fell back to `ask` with no word (now a `warning` in the reply, important for an overnight run); `report_path` could point at a file that was never written; unfinished phases were not in the report; header fields were not cleaned.
- **Not done:** no automatic detection of `claude -p` (Claude Code gives hooks no headless flag), so unattended use is a setting, not a guess; no live e2e of `auto_approve` yet (the path reuses the approved one, tested at gateway level).
- Spend about $2.65 of $5.

## v0.2, slice 32 (what it costs: usage logging and a first benchmark, chosen by the user, 2026-11-22)
- **Built:** the end note and `run.json` now carry each phase's own token counts and model (from the Agent tool result: `totalTokens`, `usage`, `resolvedModel`, summed over attempts, refreshed after the run ends), and `test/e2e/bench.ts` (`E2E-bench`): the same prompts and main model with and without loadout in one sandbox, results in `evals/bench.json` / `evals/bench-history.json`.
- **Result, plainly: on a tiny task loadout costs more, not less.** Task: add a function, then its tests (passes the same check in both conditions, 3 of 3 cells).
  - Sonnet main: baseline $0.04 and 8 s, loadout $0.18 and 55 s (4.5x).
  - Opus main: baseline $0.10 and 13 s, loadout $0.28 and 71 s (2.8x); the main agent wrote more output tokens with loadout (3,051 against 1,257) because it orchestrates (scout, `loadout_next`, launch prompts, results) on top of doing nothing the baseline did not.
  - After moving the inline phase brief into a file the Agent prompt only points at: Opus loadout $0.24 and 59 s (2.1x), main output 2,361 tokens. The saving was real (about 20 percent of loadout's own cost) but the gap remains.
- **What this does and does not say:** the PRD's "30 percent fewer Opus tokens" target is not met on a task this small, and one task with one run per cell cannot tell where the crossover is. The design only pays off when the work moved to cheaper models is large compared with the orchestration the main agent does, which a 20-line task is not. The next honest step is a task big enough for several phases (spending about $1 to $2 per pair on Opus), not more tuning on small ones. Hooks, scout and gates add time (about 4 to 5x here) regardless of cost.
- **Review caught 6 (2 important), all addressed:** the brief path in the prompt is now absolute and a failed brief write falls back to putting the brief in the prompt (and happens before the phase is saved as running, so nothing sticks); usage is attributed to the phase that is running, not an earlier one with the same name; the failures that were swallowed are logged; the bench saves after every cell so a late failure does not lose paid results.
- **Not done:** per-phase usage is recorded only for phases launched through the Agent tool; the scout's and the semantic check's cost are not logged (the session result has the total); `loadout stats` does not show tokens yet.
- Spend about $3.6 of $5 (bench pairs $0.22 + $0.38 + $0.36). I stopped here on purpose: the signal was clear and the remaining $1.4 should not be spent on tiny tasks.

## v0.2, slice 33 and 34 (benchmark on larger models through a free model service, 2026-11-22)
- **Setup:** a free OpenAI-style model service. `scripts/oai-proxy.ts` translates Claude Code's Anthropic requests (messages, tools, tool results, event stream) to OpenAI style, waits out 429 and 5xx on the same model, and logs one line per request; `scripts/bench-watch.ts` is a live read-only view of a running benchmark.
- **Findings about the free service:** Groq-style models (`gpt-oss-20b`, `gpt-oss-120b`, qwen) answer tiny prompts but are rate limited at Claude Code's request size (about 10 to 20k tokens each), so the scout failed and the run silently became a baseline plus overhead. Mistral, Google and NVIDIA-hosted models accepted a 39k-token request with tool calls in 2 to 4 s. Tiers used: opus = nemotron-3-ultra-550b, sonnet = ministral-14b, haiku = gemini-3.5-flash-lite.
- **A real product bug found by the larger model:** the 550B main agent read `loadout_next` as "start the phase", slept waiting for it, tried to report the result itself, paused the run and did the work alone. Fixed in slice 34: the reply now says it does not start the phase and tells the agent to call the Agent tool now; a phase that was handed out but never started is handed out again after 15 s with a plain nudge (no retry spent).
- **Result after the fix (one task, one run per cell, tokens as the models report them):** both conditions passed the same check. Top tier output 1,144 to 6,230 tokens (5.4x), input 102k to 965k (9.4x); the middle tier did 3,157 output and 181k input; time 35 s to 345 s (36 rate-limit waits). The main agent kept reading and editing between phases and a phase subagent tried a main-agent-only tool.
- **What it does and does not say:** with a middle tier much weaker than the top one, loadout costs more top-tier tokens on a tiny task, not fewer; the run does not test the design with real tier differences (Opus and Sonnet) or at scale, and free models are non-deterministic. The earlier Claude runs (2.1x on Opus) are the better-controlled comparison. The 3 other tasks, including the 3-phase `textstats`, were not run.
- Real-money spend is unchanged (about $3.6 of $5): the proxy runs cost nothing; the dollar figures Claude Code printed for them are meaningless.

## v0.2 progress, 2026-11-22
Done: phase runner, checkpoint, fix loop, Stop guard, pause/resume, model fallback, profiles, MCP proxy, `loadout_request`, stats, agent identity, hard guards, semantic gate, unattended runs. Not done: parallel phases and worktrees, native MCP inside phases, `mcp-exec`, write approval for MCP servers, HTTP and OAuth MCP servers, Mode 1 framework pieces, token logging per phase.

## Summary and verdict
Milestone B totals, the always-on tools and the verdict are in [EXPERIMENT.md](EXPERIMENT.md).

Phase 4 code review gate (standard depth, 21 files): 4 critical, 10 warning, 6 info.
- **Most valuable catch:** two data-safety bugs in shipping code (`links.ts`).
  - A race on EEXIST could make `unlinkSkill` delete a user's own skill folder.
  - A symlinked marker file let the copy fallback overwrite any file the user can write.
  - The 04-01 executor's own tests, the plan checker and the verifier would not have caught either. The reviewer reproduced both with throwaway scripts.
- **Also caught:** `--restore` could wipe `~/.claude.json`, the $1 cap didn't actually bound spend, and the S2 and S8 ledger costs were 3.6x and 8.4x too high.
- **Fixes:** `gsd-code-fixer` fixed all 14 critical and warning findings in atomic commits, with regression tests (347 tests). It corrected the ledger costs from the committed fixtures without re-running any spike.
- **Lesson:** across Phases 3 and 4, the code review gate found the highest-impact problems of any GSD step. Run it at standard depth or higher on any phase with shipping code.

## v0.2, slice 35 (launches wait instead of polling, 2026-11-23)
- **Built:** every phase launches inline as `general-purpose` with `run_in_background: false`, because named `lo-*` agents are not loaded on a background-notice turn (seen in the free-model bench). The scout instruction and the `loadout_next` text now say to wait and not poll. Four tests changed to match.
- **Free-model rerun (stopped part way, at the user's request):** the phases did launch this time, but the free middle-tier model hit rate limits (41 retry waits), so the run was too slow to finish.
- **Real Claude, reverse-words, Opus main:** baseline $0.11 and 16 s (1,474 Opus output tokens). Loadout $0.26 and 69 s (2,230 Opus output, 2,589 Sonnet, 765 Haiku); both passed. The main agent made 11 tool calls, all 3 Agent launches were in the foreground, and it did not poll or sleep. It still runs `cat` and `pytest` itself after each phase to check the work, which is most of its remaining overhead.
- **Compared with slice 33's Opus run** ($0.24, 2,361 main output): about the same. On real Claude the polling waste was not there to begin with; it was a free-model behaviour. The tiny-task gap (2.4x cost) stays.
- Spend about $3.97 of $5 (this pair $0.37).

## v0.2, slice 36 (approval hands over the first launch, 2026-11-23)
- **Found by the textstats bench (real Claude, Opus main):** the first run stopped at the plan checkpoint, because nobody answers in a one-shot session; the bench now sets `checkpoint.mode: auto_approve`. The second run passed, but no phase subagent ran. Auto-approve answered only "call loadout_next", and Opus wrote the code, tests and report itself, then paused the run as redundant.
- **Fix:** approving, by hand or automatically, returns what `loadout_next` returns (the first launch and its "call the Agent tool now" instruction), as resume already did.
- **Live after the fix:** baseline $0.16, 35 s, 3,551 Opus output tokens. Loadout $0.39, 123 s: Opus $0.235 (3,701 output, including writing the plan as phase 1), Sonnet $0.146 (5,843 output, three phases), Haiku $0.006 (scout, 4,751 output). Both passed. The main agent made 13 tool calls with no polling.
- **What it says:** the work did move to Sonnet, but Opus still spent about as much as doing the whole task alone (architecture phase plus orchestration). On a task this size, loadout costs 2.4x. Opus savings need tasks where the code and tests phases are much larger than the plan.
- **Lesson for the tool experiment:** an instruction inside a tool result ("call X next") is weak; a tool result that carries the next action itself is followed.
- Spend about $5.21. The user raised the total cap from $5 to $10.

## v0.2, slice 37 (headless mode, 2026-11-24)
- **Built:** the gateway treats a session as headless when `CLAUDE_CODE_ENTRYPOINT` is `sdk-cli` or `CLAUDE_CODE_SESSION_ATTENDED` is `0` (S14, observed and undocumented), or when `LOADOUT_HEADLESS=1`. A headless checkpoint follows `headless.checkpoint` (`stop` by default, or `auto_approve`) and never asks a question. The bench now sets `headless.checkpoint: auto_approve`.
- **Not done:** exit code 3 for `claude -p`. Claude Code owns that process's exit code; loadout only ends the turn and writes `checkpoint.md`.

## v0.2, slice 38 (phase MCP through the proxy, 2026-11-24)
- **Built:** a phase's proxyable MCP items (at most 3) are stored on the phase as `mcp`. The phase brief names them and points to `loadout_find`, `loadout_describe` and `loadout_call`. At launch the servers join the session's active ones (4 at most), so `loadout_find` lists their tools.
- **Decision:** the user chose (2026-11-24) the proxy for phases, replacing D11's "native for phases". Phases are inline `general-purpose` agents since slice 35, and those cannot carry native `mcpServers`.
- **Not done:** `loadout mcp-exec` (native phase servers) is not built.

## v0.2, slice 39 (token saving: split gate, slim phase agents, hook handover, 2026-11-24)
- **Built:** a split gate (phases scored S=1, M=3, L=8 over the subagent phases; below 4 the plan stays in one main-thread phase; `+split` forces a run). Phases now launch as installed `lo-phase-<kind>` agents (no Skill tool; the brief file names skill paths, MCP servers and carries input handoffs up to 6,000 characters each). When a phase's Agent call returns, the PostToolUse hook hands the main agent the next launch (`[loadout] Next:`). A new bench task, `inventory`, is big enough to split.
- **First run (real Claude 2.1.323, Opus main, one run per cell): 6/6 cells passed.**
  - reverse-words: baseline $0.105, loadout $0.135 (was $0.262). The gate kept it in one thread ("kept in one thread: splitting would cost more than it saves"), so it is now 1.29x baseline instead of 2.4x.
  - textstats: baseline $0.153, loadout $0.402 (was $0.387): Opus $0.238, Sonnet $0.159, Haiku $0.005. The scout sized tests M, so the score was 5 and it split (expected to stay in one thread).
  - inventory (new): baseline $0.309, loadout $0.410 (1.33x): Opus $0.264, Sonnet $0.140, Haiku $0.005. Loadout's Opus spend was below the Opus-only baseline.
- **What worked:**
  - Phase agents start at about 5.1k tokens of context (was 12.3k with `general-purpose`). That is above the 3.3k live check because of the four loadout MCP tool schemas.
  - The hook handover worked every time: 0 `loadout_next` calls across both split runs; the main agent launched each next phase straight from `[loadout] Next:`.
  - Main Opus on textstats: 9 API calls and 200k cache reads (was 12 and about 260k).
- **What did not:**
  - Claude Code refuses a subagent's Write to `report.md` ("Subagents should return findings as text, not write report files"). The report phase failed in both split runs, the run ended `failed`, and Opus wrote `REPORT.md` itself (3 more Opus calls). That ate the textstats saving.
  - Guard false positives on Bash heredoc writes in phases: "outside the project" and "loadout's own files are off limits" for `cat > textstats.py`, and "may write tests, not src" for `cat > .loadout/runs/<run>/tests.md`. The phases retried with Write.
- **Fixes after the first run (Task 6):** a report phase passes `report_markdown` (and `report_path`) to `loadout_phase_result`, and the gateway writes the handoff and the project file. The phase guard ignores heredoc bodies for plain data writes (`cat > FILE <<W`, `tee FILE <<W`, commit messages).
- **Second run (textstats and inventory only, after Task 6): 4/4 cells passed.**
  - textstats: baseline $0.172, loadout $0.173 (first run $0.402). This time the scout sized every phase S (score 3), so the gate kept it in one thread: 4 Opus calls, no phase agents.
  - inventory: baseline $0.231, loadout $0.409 (first run $0.410): Opus $0.253, Sonnet $0.153, Haiku $0.003. The run ended `completed`: the report phase passed `report_markdown` with `report_path: REPORT.md`, and the gateway wrote both files. There were no guard denials and no `loadout_next` calls. Phase agents again started at about 5.1k tokens.
  - Opus still made 12 calls (284k cache reads). It read the p2 brief before launching it, and it fixed REPORT.md with 2 Edits. The report phase used the report policy's sections ("What was built") instead of the task's "Design", and the gate passed because it checks the policy's sections.
  - Baselines vary between runs: inventory cost $0.309 in the first run and $0.231 in the second. With one run per cell, ratios move by about 30%.
- **Spend:** first run $1.51 (cap $1.8), second run $0.99 (cap $1.2); total about $7.84 of $10.
- **Final review, fix wave and the double-launch guard (2026-11-24):** the whole-branch review found 4 important issues plus a reissue cap; one fix wave closed all 9. Its re-review found that removing the 15 s `loadout_next` gate let a phase launch twice (the second copy unbound and unguarded, or binding as the next phase of the same kind). The user chose to fix it before merging. It took 3 builder rounds, each re-reviewed:
  - One launch per hand-out: PreToolUse allows an `Agent` call for `loadout <key> <kind>` (or any `lo-phase-*` type) only for the phase awaiting start with no launch in flight, and `loadout_next` returns `waiting_on` meanwhile (2-minute expiry). Unbound `lo-phase-*` agents cannot report or write.
  - The rounds kept turning up holes the code alone could not show: a late reissue that never bound, a bound phase re-offered after 10 minutes, fix-loop re-checks inheriting the old agent's ids, and a dead bound agent stalling the run.
  - **Biggest find:** the installed PreToolUse matcher never included `Agent|Task`, and the PostToolUseFailure matcher was `^Bash$`, so the launch guard had never fired live. Both matchers are fixed, and `loadout doctor` now fails on out-of-date matchers and says to run `loadout install`.
  - **Live check:** in interactive Claude Code 2.1.331 every Agent call returns `async_launched` at once, even with `run_in_background: false` (the parameter is dropped). So a phase the user backgrounds with Ctrl+B cannot look like a finished one there. Headless `-p` (the bench) runs agents in the foreground.
- **Third inventory run (after the guard):** passed, $0.46 against a $0.31 baseline, but only p1 ran as a phase agent. The code phase built the wrong API (`update`/`total`, no CSV export) because a non-report brief carried only the scout's 160-character goal. Opus rewrote everything itself and paused the run. Fix: every phase brief now carries the user's request (capped at 2,000 characters).
- **Fourth inventory run (after the brief fix): passed.** Baseline $0.341, loadout $0.416 (1.22x): Opus $0.252, Sonnet $0.157, Haiku $0.006. All three phases ran as `lo-phase-*` agents, with no launch denials and no `loadout_next` calls. Opus spend was 26% below the Opus-only baseline. One leak remains: the Haiku report phase again wrote "What was built" instead of the task's "Design" heading, and Opus fixed it with Bash. Opus then made 4 more Bash calls, including an unrequested infinite-price fix.
- **Tools:** Superpowers' review loop caught real correctness bugs on every round, but each fix to a guard opened a new edge, the same pattern as the heredoc guard. The live benchmark caught what all the reviews missed (a guard that never fired, a brief without the spec).
- **Spend:** fix rounds and reviews are on the plan; benchmarks after the guard: about $2.0 (two capped runs at $1.0 each).

## Dogfood cost work (2026-11-25)

- **Built:** skill cards (Sonnet writes a card once; a side-by-side test against the full skill decides; 11 of 13 curated cards ship in `registry/cards/`), modes in phase briefs, the first phase launch in the plan note, cheaper bug-hunt re-checks, questions route unless `!raw`, partial phases end a run as needing input, `plugins migrate` for claude.ai-synced plugins (77 skills copied on the author's PC). Details in `docs/DOGFOOD.md` rows 36-53.
- **Measured:** loadout costs 1.26x the baseline on `textstats` + `inventory` (Opus, 3 runs), down from 1.44x. Main-model output fell from 7,724 to 4,870 tokens.
- **Learned:** the scout is not the cost (Haiku, under a cent); main-session turns and the skill lists loaded into every turn are. Phase subagents had been skipping the skills they were told to read; pasting a tested card fixes that and costs less. Long process skills (brainstorming, writing-plans) do not compress into a card.
- **Spend:** cards $3.85, bench $3.08.

### Dogfood: open rows closed, in-hook scout for /load (2026-11-29)
- **Built:** `doctor` sees plugins switched off with `/plugin` (#56); `plugins migrate` covers standalone claude.ai skills (#49); a warm-up and the 50 ms product budget for the flaky CI perf check (#59); `/load` runs the Haiku scout inside the prompt hook and falls back to the subagent (#62).
- **Learned:** the CI failure was found only because CLAUDE.md says to check `gh run list` after a push (the push itself said nothing). The first live in-hook scout call failed (`claude --json-schema` rejects zod's `$schema` key), and the fail-open fallback would have hidden it: unit tests with a stubbed scout cannot catch this, so one live call belongs in every new `claude -p` path.
- **Spend:** one live scout call, $0.0011.

### Token work: result cap and a fair benchmark (2026-11-29)
- **Built:** `loadout_call` cuts downstream text at 8,000 characters with a note (#66); the bench sends `/load <task>` and counts the in-hook scout's cost (#67); a larger bench task, `bookshelf` (#68).
- **Measured:** small tasks 1.22x the baseline (was 1.26x); the larger `bookshelf` task 0.90x: loadout's first saving, from Opus doing about half the turns while Sonnet phases do the work.
- **Learned:** the first bench run quietly measured the old scout path: Claude Code does not pass `CLAUDE_CODE_OAUTH_TOKEN` to MCP servers, so the gateway's `claude -p` had no login in the sandbox and fell back. A fail-open fallback needs its own check in every measurement. Loadout's fixed overhead per turn (tool, agent and skill lists, about 2.7k tokens) costs about $0.01 per task, so it is not where the money goes.
- **Spend:** $3.16 (the invalid run) + $2.87 + $2.54.

### v0.2: MCP write approval (2026-11-30)
- **Built:** the guard asks once per server per session before a mutating `loadout_call` to a `risk: write` server; `call()` accepts it within 120 s of the ask or after approval; headless runs approve at the checkpoint with `approve_write`. Rule 8 in ARCHITECTURE §7.4 describes it.
- **Learned:** the task review caught that `approve_write` let the model approve servers the user never saw; it is now scoped to the write servers on the checkpoint card. Known limit: an ask is recorded when the dialog opens, not when the user answers. Not yet checked live: whether `bypassPermissions` shows the ask.
- **Process:** Superpowers subagent-driven: 3 implementer tasks, 4 reviews and 1 fix round.
- **Final review (Opus):** found two bypasses that 4 task reviews had passed (a declined ask surviving a restarted server; a late hook recording an ask). Both sat between tasks and the existing gateway behaviour (pool cache, state queue), which per-task diffs do not show.

### v0.2: the §8.4 walkthrough (2026-11-30)
- **Built:** `test/e2e/walkthrough.ts`, one real run per sample project (python, web, docs) on a fresh install.
- **Measured:** 3/3 passed on Linux, $2.52 in all ($0.85, $0.97, $0.70). macOS and Windows were not run, so the v0.2 "done" line (all 3 OSes) is not met yet. No single-thread baseline was run for these three.
- **Learned:** every run hit guard denials on temp-folder probe files, which unit tests had not shown (DOGFOOD #74). `--capture` empties the spike's staging folder, so each run's transcript has to be copied out before the next.

### v1.0 start: support bundle, self-update, signing, SBOM, docs (2026-11-30)
- **Built:** `loadout support-bundle` (redacted, files picked by name), `loadout self-update` with `--rollback` (ed25519-signed manifest, checksum, trial run, automatic rollback), release signing plus a CycloneDX SBOM, CONTRIBUTING and FAQ; corrected stale README claims and a wrong data-folder path.
- **Open for the owner:** create the signing key (`bun scripts/release-keygen.ts`) and publish a release. Until then self-update refuses to run. Not tried against a real release.

### v1.0: clean-install and NFR tests (2026-11-30)
- **Built:** `scripts/clean-install.ts` as a CI job on Linux, macOS and Windows; `test/integration/nfr.test.ts` (NFR-3, 4, 8, 10).
- **Found by them:** the status line missed its 50 ms budget (62 ms; bytecode build fixes it, DOGFOOD #78); three registry items can never activate on a fresh install (#77). Both had passed every earlier test and review.
- **Process:** done inline without subagents or the full Superpowers brainstorm/plan cycle, on the owner's instruction to keep going.

### v0.2: MCP over HTTP (2026-11-30)
- **Built:** proxy for streamable-HTTP MCP servers; auth headers filled from the secret store, redacted from errors, no redirects. HTTPS only, or HTTP on localhost.
- **Not checked:** no real third-party server yet. OAuth is not supported.

### v0.2: parallel phases (2026-11-30)
- **Built:** tests, bug hunt and research run two at a time (`+fast`, two large phases, or `parallel.default: allow`). No worktrees, so source writers stay one at a time.
- **Process:** short design note, tests first, one Opus review of the branch; no separate plan document (inline, owner's instruction to keep going).
- **Review (148k tokens, 7 min):** three real bugs that 1281 passing tests missed: a pair's MCP servers cut off at the 4-server limit (also true of sequential runs before this change), grouping that moved a bug hunt ahead of a later code phase, and swapped agent types binding to the wrong phase. All fixed test-first.
- **Not checked:** no real model run, so unknown whether the main agent makes both calls in one message or the scout leaves phases independent.

### v0.2: parallel phases checked live (2026-11-30)
- **Measured:** one real run (Python sample, `+split +fast`): `tests` and `bughunt` launched in one message and ran together; run completed, $1.04. A first run ($1.14) lost its result to the harness config guard (DOGFOOD #79).

## v0.2.0 pre-release checks (2026-12-01, Linux, Claude Code 2.1.323)
- **Routing:** precision 0.97, recall 1.00 on 45 of 47 cases; the other 2 stopped on the per-session budget cap and a timeout.
- **Live end to end:** MCP proxy, medium run and big run each 3 of 3; clean-machine session 2 of 3 (in one run the small model linked no skill). Clean install and uninstall with the real binary passed.
- **Learned:** three live checks had gone stale without anyone noticing (opt-in `/load`, installed phase agents, hook handover). They only run when someone pays for them, so a design change can break them silently.
- **Spend:** about $1.08.

## v0.2.0 released (2026-12-01)
- Public repo `AdithyaK3106/loadout`, signed release, all ten targets.
- Checked on Linux against the real release in a throwaway home: one-line install, `library sync`, `registry build`, `doctor`, `self-update --check`, signature, uninstall. `settings.json` came back with the same settings but reformatted (a `settings.json.bak` stays). No live Claude session was run with the downloaded binary, and macOS and Windows were not tried by hand.

## `loadout add` (2026-12-01, for v0.2.1)
- **Built:** a tick-box picker (plugins, claude.ai skills, own skills, catalog), also the last step of install, with a notice for new items. Originals are switched off by settings only.
- **Checked:** unit tests; the built binary in a real terminal (tmux) with adopt and full undo; clean install; live checks that the settings entries really unload originals.
- **Found by running it, not by tests:** switched-off plugins were missing from the list (the main thing the owner wanted back); a warning printed twice.
- **Found by the review:** nine data-safety problems, among them a read-only settings file being rewritten, a settings backup landing in the user's git repo, and project skills being routed in every project. All fixed test-first. Its one possible critical was disproved by a live check.
- **Process:** Superpowers brainstorm, plan, native execution, one review. The owner reshaped the design after the first version ("like the npx pickers"), which cost one spec and no code.

## v0.3 simplification, overnight run (2026-12-02): slices 1 to 9
- **Built:** the `loadout ai` command contract with plan and review tokens and one undo history, routing by default through the `loadout_route` tool, setup steps, monthly spend ledger with cap, cap dialog, start check, and the gateway hook backstop. Issues #23 to #31.
- **Process (Superpowers):** tests written first and watched failing from slice 2 on. Slice 1 wrote tests and code together, so its RED was not seen. One plan per slice was not written; the issue body and spec section served as the plan.
- **Reviews:** a read-only reviewer after slices found real faults that the green suite missed: trust granted without a token, repair undo deleting a settings file it could not read, an update installing a version nobody approved, the edit guard open while the scout ran, a paused gateway that never re-read the ledger (so "ignore this month" did nothing), and an approved big job ignoring the cap.
- **Reviewer misses:** it called the current model prices wrong from older knowledge; the table was checked against the shipped model list instead. Its Haiku cache-read doubt is still open.
- **CI:** two Windows failures, both timing (lock budget under 100 concurrent writes; one hook latency test on a slow runner).
- **Not checked yet:** no real model run; whether the subagent transcript is fully written when `SubagentStop` fires.
- **Tool friction:** a Claude Code safety check refused one multi-line script command it could not parse; writing the script to a file first worked.

## v0.3 simplification: slices 10 to 14, definition of done (2026-12-03)

- Slices 10-14 done (#32-#36): subagent skill names and cards, uninstall, old commands removed, dev mode and scripted scenarios, real-model run.
- Layer one: eight scenarios in normal and bypass mode, scripted, in CI on three OSes.
- Layer two (`bun test/e2e/labelled.ts`, Linux, Sonnet 5.5 main, 94 tools): routed 100% (need 95), false skips 0% (max 5), chat routed 0% (max 2), hook p95 36 ms measured from the stream (max 50), start check 29 ms (max 300), scout $0.0007 per routed prompt (max $0.01), expected add-ons missed 0, extra add-ons picked 6. Cost $1.79.
- Haiku as main model: 80% routed. Cost $0.11.
- Real-model cost for this run: about $3.2 (labelled runs $0.15 + $0.82 cut short + $1.79 + $0.11, fact probes $0.26).
- Cut-short run: the usage limit hit mid-run and the runner counted the dead sessions as skips (45% routed). It now stops on a session that never reached the model.
- Tools: Superpowers TDD held up for the slices; the read-only reviewer agent found real defects each time it ran (purge following a symlink, `doctor --json --fix` passing the read-only guard).
