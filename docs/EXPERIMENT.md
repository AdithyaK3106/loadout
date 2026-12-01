# The tool experiment: GSD vs Superpowers

Loadout was built partly to learn how useful popular Claude Code add-ons are. This is the summary. The raw notes, good and bad, are in [SCORECARD.md](SCORECARD.md).

## Read this first
This is **not a controlled A/B test**. One author, one project, one run of each. Milestone A was test-heavy platform work with many unknowns; milestone B was feature work on the base A had built. Differences below may come from the work as much as from the tool.

## Set-up
| Milestone | Framework | Work | Dates (2026) |
|---|---|---|---|
| A | GSD 1.42.3 | 17 platform spikes and the cross-platform layer, 7 phases | Nov 12–15 |
| B (v0.1) | Superpowers 7.0.2 | the router core, 21 slices | Nov 15–22 |

Ponytail, Caveman and RTK were on for both.

## Numbers
| | A: GSD | B: Superpowers (v0.1) |
|---|---|---|
| Tokens priced at API rates (ccusage; the author paid a subscription) | $184 | about $81 |
| Output tokens | 3.30M | about 1.36M |
| Commits | 418 | 153 |
| Commits whose subject starts with `fix` | 91 (22%) | 42 (27%) |

The A token figures were recorded when it closed. The B token figures were rebuilt on 2026-12-01 from local session logs (two sessions), so treat them as rough. Commits are counted from the private history with `git log` (A: up to the `v0.0` tag; B: after it, through Nov 22); the scorecard's earlier A count (389 and 77 `fix(`) was taken before the close-out and with a narrower match. Cost per commit is not a measure of value: commit sizes differ.

## GSD
**Helped**
- State lives in files, so resuming after usage limits and restarts was trivial.
- Research steps found real facts early (a locked keyring, a free way to measure skill pickup).
- Code review found serious bugs in every phase it was recorded for, including two data-loss bugs in file linking and a recorded test result that was wrong.

**Got in the way**
- Heavy ceremony: 1,079 plan lines for about 6 small source files in the first phase.
- Many seams: false-positive gates, state commands rejecting their own arguments, parallel worktree execution that stopped being usable.
- Plan-checker loops often argued about bookkeeping.
- One research agent installed an unreviewed Python package without asking.
- Its first question style lost a user new to the domain; plain-prose explanation fixed it.

## Superpowers
**Helped**
- Less ceremony per task; context stayed small because briefs and reports moved as files.
- The independent review kept finding real bugs in code whose tests already passed.
- One builder check on the spec found 3 real gaps before planning.

**Got in the way**
- Skills did not load when the session started in a subfolder.
- Reviewers could not write their own report files.
- 1 of 10 implementers in the first slice skipped the failing-test step.
- Later slices were built inline with a single review, so they did not test the full workflow.

## What mattered more than the framework
- **An independent review after the tests pass** was the most valuable step under both.
- **A live run against real Claude Code** caught what no review did: a guard that never fired, a subagent brief without the task, a login that did not reach a child process.

## Always-on tools
- **RTK:** `rtk gain` reports 19.5% of shell-output tokens saved (476k). That figure covers every project on the author's machine, not only this one. It sometimes compressed output a reviewer needed in full.
- **Ponytail and Caveman:** no effect was measured. No claim either way.

## Verdict
**Superpowers, as the default for building.** It carried less ceremony and its reviews were as useful. GSD's file-based resume is worth borrowing for long platform work. This is the author's judgement from one project, not a measured ranking.

## For loadout
Lessons that changed the design: batch questions and explain before asking; do not trust an instruction that says "call X next" when the result can carry the next action; give subagents the skill text, not a path to it; measure fail-open fallbacks, or they hide failures.
