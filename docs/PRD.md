# Loadout — Product Requirements Document

| | |
|---|---|
| Status | Draft 2, ready for Phase 0 |
| Date | 2026-11-12 |
| Repo | `/work/loadout` |
| Companion doc | [ARCHITECTURE.md](./ARCHITECTURE.md) (components, flows, full API reference, schemas, production readiness) |
| Platforms (v1) | Linux (x64, arm64, glibc and musl), macOS (x64, arm64), Windows 10/11 (x64, arm64), WSL2 |
| Hosts | Claude Code (v1–v2), Gemini CLI (v3) |
| Language and runtime | TypeScript, shipped as one self-contained binary per platform (`bun build --compile`). The user doesn't need Node, Bun or Python. |

---

## 1. Summary

Loadout is a production-grade companion for Claude Code. It picks the right add-ons for each prompt and switches them on automatically: skills, subagents, MCP servers, behavior modes (Caveman, Ponytail, RTK…) and workflow-framework techniques (Superpowers, GSD, gstack…). A Haiku subagent inside the session (the **scout**) reads the request and chooses from a registry of about 130 vetted add-ons, and loadout activates only what that task needs.

For big multi-part prompts, loadout splits the work into **phases**. Each phase gets its own add-ons, its own model and its own subagent, with one approval checkpoint after the architecture is drafted.

It installs with one command on any supported computer, runs entirely locally, and is designed to fail open: if loadout breaks, Claude Code carries on as if it weren't there.

## 2. Problem

1. **Too many add-ons to remember.** The ecosystem has hundreds of plugins, MCP servers and skills. Users can't recall which one fits which task.
2. **Installing everything makes Claude worse.** The skill list gets about 1% of the context window. Past that, descriptions get dropped and Claude picks the wrong skill or none. Each MCP server adds tool definitions and a running process. Synced plugins can't be muted: one sales plugin adds about 45 skills to every session.
3. **Built-in auto-selection is inconsistent at scale.** Claude only sees names and descriptions and decides on its own.
4. **Big prompts waste money.** Planning, coding, testing, review and reporting in one long Opus thread costs more and degrades as the context fills up.
5. **Frameworks overlap and fight.** Superpowers, GSD, Spec Kit and BMAD each want to run the show.
6. **Existing helpers are fragile and single-platform.** Community skill-activation hooks are bash scripts that assume Node, a POSIX shell and a particular directory layout.

## 3. Goals and non-goals

### Goals
- G1. Users never have to remember add-on names. The right ones load automatically, and users can see what loaded and why.
- G2. Keep the context small no matter how big the library grows. Only active items cost tokens.
- G3. Split big prompts into phases, each on a matched model, to save tokens without losing quality.
- G4. One checkpoint for big work, where the user approves both the design and the execution plan.
- G5. **Fail open.** A loadout failure never blocks a prompt or breaks a session.
- G6. **Runs on anyone's computer:** one-line install, no runtime dependencies, the same behavior on Linux, macOS and Windows.
- G7. **Safe by default:** pinned and reviewed third-party code, approval for write-capable servers, secrets in the OS keyring, signed updates.
- G8. **Production operability:** versioned state with migrations, clean uninstall, `doctor`, a diagnostics bundle, updates you can roll back.
- G9. The router improves over time from its own misses, and nothing changes without the user's approval.

### Non-goals
- No cloud backend, no account and no telemetry. Network use is limited to library and registry fetches, self-update and MCP servers the user activates.
- Not a replacement for frameworks. Loadout uses their techniques, or hands control to them on request.
- No non-Claude model for routing in Claude Code.
- No support for remote or cloud Claude Code sessions (claude.ai/code on the web). Loadout needs a local install.
- Loadout doesn't edit the user's code. It only configures what Claude has available.

## 4. Users and scenarios

**Primary user:** a developer using Claude Code daily on a personal machine (any of the supported platforms). They do web, Python/AI and non-coding work, may or may not use bypass-permissions mode, and may or may not have Node, Python, Git or Docker installed.

**Secondary users:** people who installed loadout from a public release and know nothing about its internals. Errors and docs are written for them.

| # | Scenario | Expected behavior |
|---|---|---|
| S1 | "fix the null check in `auth.ts`" | Small tier. Scout picks the LSP add-on and Ponytail. No phases. About 3–6 s of scout time. |
| S2 | "yes do it" / "continue" | Smart skip. No scout runs, and the current loadout stays. |
| S3 | "add Stripe subscriptions" | Medium tier. Payments risk switches on the strict profile. Code and tests run on Sonnet. Stripe is read-only unless approved. A one-line plan per phase, no stop. |
| S4 | "plan the architecture, write the code, write tests, find bugs, write a report" | Big tier. ① Architecture in the main session, then the checkpoint card, then ② code, ③ tests and ④ bug hunt (parallel only if needed), a fix loop of at most 3 rounds, then ⑤ the report. |
| S5 | "write a launch blog post and email sequence" | Non-coding. marketingskills and humanizer. Caveman off. |
| S6 | "use GSD to build this" | Mode 2: GSD runs the phases, and loadout supplies the add-ons. |
| S7 | Compaction or `claude --continue` mid-run | The run summary is re-added to the context and the run resumes. |
| S8 | "we also need to scrape their pricing page" | `loadout_request` adds Firecrawl for that phase only. |
| S9 | New Windows laptop, Node not installed, not in bypass mode | Install with one PowerShell line. Works the same way. Permission prompts appear for downstream MCP calls, as they would natively. |
| S10 | Project isn't a git repo and has no tests | Parallel code phases are turned off, since worktrees need git. Strict test-first falls back to "plan check + review", and the card says so. |
| S11 | Pro plan without Opus access | The model policy drops to the best available model, and the card shows the substitution. |
| S12 | `claude -p` in CI (headless) | No interactive checkpoint. Behavior follows `headless.checkpoint` (default `stop`, which writes the plan and exits with code 3). |

## 5. Decisions log

| # | Decision | Choice |
|---|---|---|
| D1 | Router | An in-session Claude subagent (`loadout-scout`, Haiku, effort low). Prompt and agent hooks are not used for routing because they can't add context. |
| D2 | When routing runs | Smart skip: follow-ups and machine-generated prompts are ignored. |
| D3 | Item cap | At most 3 skills per phase. |
| D4 | If the scout fails | Keyword fallback, and the prompt is never blocked. |
| D5 | Activation | Active items stay installed natively. Dormant items are linked in when needed. |
| D6 | Library contents | Current add-ons plus the catalog's skill packs, with rarely used synced plugins migrated in. |
| D7 | Active/dormant split | Automatic, based on usage. Demotion asks first. |
| D8 | Learning | Loadout proposes changes and the user approves them. |
| D9 | Extras in v1 | Status line, project detection, `/loadout-why`, learning from misses. |
| D10 | Scope | Claude Code first, Gemini CLI in v3. |
| D11 | MCP | Loadout's own lazy gateway. **Proxy tools** in the main session (MCP-spec compliant). **Native** `mcpServers` for phase subagents. |
| D12 | Modes | Toggled per prompt and per phase by the gateway. Installed plugins' hooks are never wrapped. |
| D13 | Frameworks | Mode 1 (default): their techniques are attached to our phases. Mode 2 (on request): the framework runs the phases and loadout supplies add-ons. |
| D14 | Big prompts | Our own phase runner. Parallel phases only when necessary. |
| D15 | Checkpoint | One merged checkpoint after the architecture phase. |
| D16 | Third-party code | Pinned commits, with diff review on update. |
| D17 | Scout enforcement | A PreToolUse guard blocks the first edit of a new task once. |
| D18 | Packaging (**revised**) | **A standalone binary plus an installer** that registers loadout with Claude Code at user scope: hooks in `settings.json`, the MCP server through `claude mcp add --scope user`, agent and skill files. This replaces "plugin": a plugin can't ship per-platform binaries at a sensible size, and it can't assume Node. A thin optional marketplace plugin (`loadout-bootstrap`) only points to the installer. |
| D19 | Language | TypeScript, compiled per platform with `bun build --compile`. No native addons. Operating-system features are reached through built-in system tools. |
| D20 | Platforms | Linux, macOS, Windows and WSL on x64 and arm64, plus x64 "baseline" builds for older CPUs. |
| D21 | Distribution | GitHub Releases with install scripts (`install.sh`, `install.ps1`) and SHA-256 checksums. Self-update checks an ed25519 signature. An npm wrapper is optional. Homebrew, Scoop and winget come in v1.1. |
| D22 | Secrets | Built-in OS stores, reached through system tools: macOS Keychain (`security`), Windows DPAPI (PowerShell), Linux libsecret (`secret-tool`). The fallback is a permissions-locked file, with a `doctor` warning. |
| D23 | Library fetch | HTTPS tarballs at a pinned commit, hash-checked. Git is not required. An offline import is available. |

## 6. Functional requirements

### 6.1 Routing
- **FR-R1** On every `UserPromptSubmit`, the gateway decides between **skip**, **route** and **in-run** within the hook budget (p95 ≤ 50 ms). Exception (user decision, 2026-11-29, DOGFOOD #62): a `/load` prompt runs the scout inside the hook (Haiku via `claude -p`, within NFR-2), so the plan is applied before the main model's first turn; if that fails, the scout subagent runs as before.
- **FR-R2** On **route**, loadout adds an instruction of 600 characters or fewer telling Claude to run `loadout-scout` with a request ID, and marks the session `needs_scout`.
- **FR-R3** The scout gets its full context from `loadout_scout_context` and submits an **intent plan** with `loadout_plan_submit`. It has no other tools.
- **FR-R4** The intent plan holds only registry IDs, phase types, sizes, risks, a confidence score and short reasons. The gateway's deterministic policies fill in models, effort, write areas, gates, parallel phases and isolation.
- **FR-R5** A plan with confidence below 0.5 activates nothing new and records an event.
- **FR-R6** If the scout fails (no valid plan after one retry), the gateway applies a keyword fallback plan, and the status line shows it.
- **FR-R7** Results are cached for small and medium tiers: the same normalized prompt in the same project within 24 h reuses the previous plan. Big runs are always planned fresh.
- **FR-R8** Prompt overrides (§8.1) always beat the scout.
- **FR-R9** Smart skip works for any language. Prompts that aren't in English are routed unless they are very short (≤ 4 words) and contain no new technical terms.

### 6.2 Activation
- **FR-A1** **Skills:** dormant skills are linked to `<claude>/skills/lo-<id>`. Linux and macOS use a symlink. Windows uses a directory junction, which needs no admin rights or Developer Mode. If linking fails, the files are copied with a marker. Activation returns both the skill name and the `SKILL.md` path.
- **FR-A2** **Agents:** phase agents are installed once per phase kind as `<claude>/agents/lo-phase-<kind>.md` with a slim tool list (slice 39). Each launch sets `model` and `effort`, and a brief file carries the goal, skill paths, MCP servers and input handoffs.
- **FR-A3** **MCP, main session:** downstream servers start lazily inside the gateway and are reached through `loadout_find`, `loadout_describe` and `loadout_call`. OAuth servers are marked `delivery: native`: they're added once in Claude Code and referred to by name.
- **FR-A4** **MCP, phase subagents:** servers are declared inline in the agent definition as `loadout mcp-exec <server-id>`. Secrets are never written to disk outside the secret store.
- **FR-A5** **Modes:** `inject`, `pretool_script` and `pretool_rewrite`, set per session, phase or prompt.
- **FR-A6** Conflicts, requirements (secrets, binaries such as `npx` or `uvx`, a git repo, a test runner) and the platform are checked before activation. An item whose requirements aren't met becomes a "setup needed" note and is not activated.
- **FR-A7** Links are reference-counted per session and released when the gateway exits or when `loadout gc` runs.

### 6.3 Phases and runs
- **FR-P1** Tiers: **small** (no phases), **medium** (2–3 phases, delegated when the policy model differs from the session model), **big** (3 or more phases, or at least 2 of {architecture, code, tests, review, report}, with fan-out and a checkpoint).
- **FR-P2** Each phase has a type, a goal, its add-ons, a model and effort level, tool rules, a write area, isolation, a handoff file with required sections, a gate and its dependencies.
- **FR-P3** `loadout_next` returns the phases that are ready to run, with the exact way to launch each one.
- **FR-P4** Handoffs go only through files under `<project>/.loadout/runs/<run_id>/`. Subagents return summaries of 10 lines or fewer.
- **FR-P5** **Parallel phases only when necessary:** they must be independent, their write areas must not overlap (or they're read-only, or they use a worktree, which needs git), **and** the user asked with `+fast` or both phases are size L.
- **FR-P6** **Fix loop:** at most 3 rounds (configurable). After 2 failed rounds the fix phase moves up one model. After the cap, the run goes to the report with the remaining issues listed.
- **FR-P7** **Gates:** a fixed check (handoff file, required sections, recorded evidence), plus an LLM agent-hook gate for phases marked `-g`. A failed gate blocks the subagent from stopping, at most twice per phase.
- **FR-P8** **Stop guard:** if the main session tries to end its turn while a running run still has phases ready, the Stop hook blocks it once.
- **FR-P9** **Recovery:** run state lives on disk. SessionStart on `compact` or `resume` re-adds a run summary to the context.

### 6.4 Checkpoint
- **FR-C1** Big runs stop exactly once, after ①. `loadout_checkpoint` returns the plan card: the design summary; for each phase its model, add-ons and modes; write areas; MCP servers that need write approval; parallel phases; fix-loop settings; model substitutions; and any profile changes.
- **FR-C2** Claude shows the card in the main session and collects one decision: **Approve / Edit / Drop phases / Cancel**.
- **FR-C3** **Edit** accepts plain English. The scout re-plans from ② and the card is shown again.
- **FR-C4** After approval the run continues to the end, unless the fix loop runs out of rounds, a phase needs write access that wasn't approved, or a secret is missing.
- **FR-C5** Medium runs show one line per phase and keep going. A plan with the same shape as one approved before can be auto-approved (configurable).
- **FR-C6** **Headless (`claude -p`):** `headless.checkpoint` is `stop` (default: write the card to `.loadout/runs/<id>/checkpoint.md` and end the turn) or `auto_approve`.

### 6.5 Models per phase
- **FR-M1** Default policy (configurable):

  | Phase type | Runs in | Model | Effort |
  |---|---|---|---|
  | scout | subagent | haiku | low |
  | architecture | main session | session model | session effort |
  | code | subagent | sonnet | medium |
  | tests | subagent | sonnet | medium |
  | bughunt (read-only) | subagent | opus | high |
  | fix | subagent | sonnet, then opus after 2 failed rounds | medium, then high |
  | report | subagent | haiku (sonnet if `report_quality: high`) | low |
  | research | subagent | sonnet | medium |
  | mechanical | subagent | haiku | low |

- **FR-M2** Escalation moves up one step and never moves down mid-run. It uses the Agent tool's per-call `model` parameter.
- **FR-M3** **Availability fallback:** if a model isn't available on the user's plan or provider, the phase uses the next best model (opus → sonnet → haiku). The substitution is shown on the card and remembered per machine.
- **FR-M4** Token use is logged per phase and model.

### 6.6 Profiles and frameworks
- **FR-F1** Profiles: **quick**, **standard**, **strict** and **spec** (see ARCH §7.8).
- **FR-F2** Risky work (auth, payments, migrations, deletion, security paths) switches to strict automatically. The card shows it and the user can turn it off.
- **FR-F3** Strict test-first: edits to files in the source area are blocked until the phase records a failing test run. If there's no test runner, strict drops to "plan check + two-stage review", and the card says so.
- **FR-F4** **Mode 1:** pinned techniques from Superpowers, GSD, gstack and Compound Engineering, plus templates only from Spec Kit and BMAD. Framework bootstrap hooks and orchestrators are never enabled.
- **FR-F5** **Mode 2:** `use gsd|superpowers|bmad|speckit`, or an accepted suggestion. Loadout installs the framework into the project (pinned), marks the run `delegated`, and supplies add-ons through SubagentStart.

### 6.7 Library and registry
- **FR-L1** Registry sources: the curated catalog that ships with each release, the user's local items, and `overrides.yaml` (approved learning changes).
- **FR-L2** `loadout registry build` produces `registry.lock.json` (commits, hashes, downstream tool lists, platform support) and `index.json` (≤ 3.5k tokens).
- **FR-L3** Library content is fetched as HTTPS tarballs at a pinned commit, SHA-256 checked, with license files kept. Skill names are renamed to `lo-<id>` in a generated copy. Paths are kept short to stay under Windows' MAX_PATH limit.
- **FR-L4** `loadout library update` shows a per-item diff and needs approval for each item.
- **FR-L5** Promotion (picked ≥ 5 times in 14 days) and demotion (unused for 30 days) are proposed through `/loadout-review`.
- **FR-L6** **Offline:** `loadout library export` and `loadout library import <bundle.tar.zst>` work for air-gapped machines.

### 6.8 Learning from misses
- **FR-X1** Logged events: plans, activations, Skill, Agent and MCP calls, requests, overrides, gates, guard denials, fallbacks, escalations, checkpoint edits.
- **FR-X2** Misses: an add-on used that wasn't planned, a `loadout_request` call, a user override, an add-on activated but never used, a fallback plan, a checkpoint edit to add-ons or models.
- **FR-X3** `loadout review` turns misses into proposals, each a diff against `overrides.yaml`, applied only on approval.
- **FR-X4** Once a week, a one-line note at session start if proposals are waiting.

### 6.9 Visibility and controls
- **FR-V1** Status line: run and phase, model, add-ons, profile, warnings, context usage and the 5-hour limit. An ASCII mode is used automatically when the terminal can't show the symbols.
- **FR-V2** `/loadout-why` explains the last plan.
- **FR-V3** Slash commands: `/loadout-status`, `/loadout-why`, `/loadout-review`, `/loadout-plan`, `/loadout-pin`, `/loadout-off`, `/loadout-on`, `/loadout-update`, `/loadout-doctor`. All are user-only (`disable-model-invocation: true`), so they cost no context.

### 6.10 Install, update, uninstall
- **FR-I1** One-line install:
  - `curl -fsSL <release>/install.sh | sh` (Linux, macOS, WSL)
  - `irm <release>/install.ps1 | iex` (Windows)

  The script detects the OS, architecture, C library (glibc or musl) and CPU features, downloads the right binary, checks its SHA-256, puts it in the user's bin folder, adds that folder to PATH if needed, and runs `loadout install`.
- **FR-I2** `loadout install` does the following:
  - checks the Claude Code version and which features are available;
  - backs up every file it will touch;
  - registers the hooks, the MCP server, the scout agent and the slash-command skills;
  - creates `<claude>/agents/` if it's missing;
  - builds the registry and fetches the library;
  - offers to set up the status line (wrapping an existing one) and to allow loadout's own tools;
  - runs `doctor`.

  It writes an **install manifest** of every change.
- **FR-I3** `loadout add` (a tick-box picker, also the last step of install) moves chosen plugins' and the user's own skills into the library and switches the originals off through settings only, and selects which catalog items are used. Running it again undoes. `loadout plugins list|migrate|restore` stay for scripts (amended 2026-12-01).
- **FR-I4** `loadout self-update` checks the ed25519 signature of the release manifest, swaps the binary atomically (on Windows, renaming the running executable first), migrates state, and keeps the previous version for `loadout self-update --rollback`.
- **FR-I5** `loadout uninstall` reverses every change in the install manifest exactly, and optionally keeps the data.
- **FR-I6** Loadout's own MCP tools are allow-listed only with consent. **`loadout_call` is never allow-listed**, so downstream tool calls still go through the user's normal permission prompts.

### 6.11 Security
- **FR-S1** Only registry IDs can be activated. All injected text comes from fixed templates filled with registry data.
- **FR-S2** Trust levels are `official`, `vetted` and `community`. Community hooks and scripts need `loadout trust <id>`.
- **FR-S3** Servers that can write data start in read-only mode where supported. Write calls are denied until approved.
- **FR-S4** Secrets live in the OS store (D22). Downstream servers get only the variables they declare. Secrets never appear in agent files, logs, the registry or the diagnostics bundle.
- **FR-S5** RTK rewrites are applied only in `bypassPermissions` mode or when the rewritten command matches the user's own `permissions.allow` rules. Otherwise the hook returns `ask`.
- **FR-S6** Paths in write areas and handoffs are normalized and confined to the project root. Loadout refuses to run if its data directory is writable by other users.
- **FR-S7** Logs stay local, are scrubbed of secrets, and rotate by size and age.
- **FR-S8** A `SECURITY.md` explains how to report vulnerabilities. Releases are signed and come with a CycloneDX SBOM.

## 7. Non-functional requirements

| ID | Requirement | Target |
|---|---|---|
| NFR-1 | Hook to gateway round trip | p95 ≤ 50 ms, p99 ≤ 150 ms, on every OS |
| NFR-2 | Scout time | p95 ≤ 8 s |
| NFR-3 | Gateway cold start | ≤ 300 ms |
| NFR-4 | Command hooks and status line (binary startup plus work) | p95 ≤ 80 ms (status line ≤ 50 ms) |
| NFR-5 | Context injected per routed prompt | ≤ 600 characters |
| NFR-6 | Scout context | ≤ 4.5k tokens |
| NFR-7 | Reliability | Fail-open everywhere. Zero prompts blocked by loadout errors in chaos tests. |
| NFR-8 | Multiple sessions at once | 10 simultaneous sessions with no lost or corrupted state |
| NFR-9 | Portability | All of D20. CI runs the full suite on every target. |
| NFR-10 | Footprint | Binary ≤ 130 MB (raised from 110 MB on 2026-11-13: Bun-compiled windows-x64 is 115.7 MB for the S11 probe alone; sizes are tracked in `evals/ledger.json`). Idle gateway ≤ 60 MB RAM. At most 4 downstream servers at once (configurable), shut down after 10 min idle. |
| NFR-11 | Privacy | No telemetry. Network calls only as listed in §3. |
| NFR-12 | Upgrade safety | State schemas are versioned with forward migrations. A binary reads state from one major version back. Rollback restores the previous binary and state backup. |
| NFR-13 | Install | Under 60 s on a 20 Mbps connection, excluding optional library packs. |
| NFR-14 | Accessibility | ASCII status-line mode. Every message is also available as plain text through `/loadout-status`. |

## 8. UX

### 8.1 Prompt overrides
| Syntax | Effect |
|---|---|
| `+<id or alias>` / `-<id or alias>` | Force or suppress an item |
| `+strict` / `+spec` / `+quick` | Force a profile |
| `+fast` | Allow parallel phases |
| `+split` | Run small multi-phase work as phases instead of one thread (implied by `+strict`, `+spec` and `+model:`) |
| `+route` / `!raw` | Force routing / skip routing |
| `+model:<phase>=<model>` | Override a phase model |
| `use gsd` / `use superpowers` / `use bmad` / `use speckit` | Mode 2 |

### 8.2 Status line
```
lo r7f3 ② code·sonnet │ ponytail · pyright-lsp · context7 │ strict │ ctx 41% · 5h 23%
lo - small | frontend-design, context7 | ctx 12%                (ASCII mode)
lo ⚠ scout fallback │ keyword plan: firecrawl
lo ⚠ offline (run /mcp → reconnect loadout)
lo off
```

### 8.3 Checkpoint card
```
LOADOUT PLAN · run r7f3 · "build expense tracker…"
① Architecture  main · opus        ✔ done → .loadout/runs/r7f3/plan.md
   Postgres + FastAPI + React; 3 services; JWT auth
② Code      subagent · sonnet  ponytail, pyright-lsp, context7          writes src/
③ Tests     subagent · sonnet  testing-strategy, playwright(native)     writes tests/
④ Bug hunt  subagent · opus    code-review, security-review, devtools   read-only
⑤ Report    subagent · haiku   humanizer, docx   (caveman off)          writes report/
Parallel: none (③ and ④ are size M)   Profile: strict (auth detected)
Needs approval: postgres-mcp (write)  Fix loop: 3 rounds, ② → opus after 2
Substitutions: none                   Isolation: none (serial)
[Approve] [Edit] [Drop phases] [Cancel]
```

### 8.4 Walkthrough: the S4 prompt
1. The gateway sees new task words, marks `needs_scout`, and adds the instruction.
2. Claude runs `loadout-scout`. It calls `loadout_scout_context`, then `loadout_plan_submit`: big tier, auth risk (so strict), five phases.
3. The gateway fills in the plan, activates phase ① and stages ②–⑤. A PostToolUse note tells the main session to start phase ①.
4. Claude writes `plan.md` with the user, then calls `loadout_checkpoint` and asks for a decision.
5. Approved. The gateway writes the brief for ② and hands the main agent its launch.
6. Claude starts ② with `model: sonnet`; each later launch comes back with the previous phase's result (`loadout_next` is the fallback). SubagentStart adds the add-ons. The gate checks the handoff. The phase reports its result.
7. ③, then ④ (one after the other). ④ finds 2 issues, so a fix round runs on Sonnet and the gates pass.
8. ⑤ is written with Caveman off. The run is done, and the status line shows the summary.

## 9. Success metrics

| Metric | Target | Measured by |
|---|---|---|
| Routing precision | ≥ 0.85 | `loadout eval routing` (60+ cases) |
| Routing recall | ≥ 0.90 | Same |
| Misses per 100 routed prompts | ≤ 10 after 4 weeks | events |
| Opus tokens on big runs compared with a single-thread baseline | ≥ 30% fewer (target to check) | 5 benchmark tasks |
| Prompts blocked by loadout failures | 0 | Chaos suite plus events |
| Hook latency p95 | ≤ 50 ms on all OSes | CI performance job plus gateway timings |
| Skill-list size at session start | ≤ 40% of the pre-loadout size | `loadout doctor --context` |
| Install success on clean machines | ≥ 99% across the CI matrix plus 3 manual clean-VM checks per release | Release checklist |

## 10. Release plan

### Phase 0: platform tests (go/no-go per item, each with a fallback)
Run on Linux, macOS and Windows before v1 code. See ARCH §14: S1–S16.

### v0.1 (private alpha)
Registry and index, gateway (hook tools, scout context and submit, activation of skills, agents and modes, status), scout, hooks, smart skip, fallback, project detection, status line, `/loadout-why`, `/loadout-status`, overrides, CLI (install, doctor, gc, secrets, registry, library), plugin migration, cross-platform layer, install scripts.
**Done when:** routing evals reach precision ≥ 0.80 and recall ≥ 0.85; chaos suite green; CI green on all targets.

### v0.2 (beta)
Phase runner, checkpoint, gates, fix loop, Stop guard, recovery, MCP proxy and lazy downstream servers, native phase MCP, `mcp-exec`, profiles, strict test-first, Mode 1 framework pieces, write areas and worktrees, token logging, headless mode, model availability fallback.
**Done when:** the S4 walkthrough passes end to end on web, Python and docs sample projects on all 3 OSes; token metric measured.

### v1.0 (GA, "production")
Signed releases, SBOM, self-update and rollback, diagnostics bundle, full docs (README, install, troubleshooting, FAQ, SECURITY, CONTRIBUTING), clean-VM install tests, a performance job, a policy for supported Claude Code versions.
**Done when:** all NFRs pass in CI, and three clean-machine installs per OS succeed.

### v1.1
`loadout review` proposals, promotion and demotion, the weekly note, Homebrew, Scoop and winget packages.

### v2.0
Framework Mode 2 and the Gemini CLI adapter.

## 11. Risks

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| Claude ignores the scout instruction | Medium | Routing skipped | PreToolUse guard, then the keyword fallback. |
| A Claude Code update changes hook or MCP behavior | Medium | Features break | Feature detection at startup, `doctor --platform`, a supported-version window, fail-open, CI against the latest Claude Code every night. |
| Windows-specific behavior (junctions, spawning, shells) | Medium | Windows features break | Phase 0 on Windows, a dedicated platform layer, Windows CI. |
| Hot-reload delays | Medium | Slower first use | Read `SKILL.md` directly. A general-purpose agent fallback. Activate early. |
| Model not available on the user's plan | Medium | Phase fails to start | Availability fallback (FR-M3). |
| Malicious third-party skill | Low | High | Pinned commits, hashes, diff review, trust levels. |
| Supply-chain attack on loadout itself | Low | High | Signed manifests, checksums, SBOM, reproducible builds in CI, minimal dependencies. |
| OAuth MCP servers can't be proxied | Certain | Limited | `delivery: native`. |
| Synced plugins re-enable themselves | Unknown (S7) | Skill list grows | Doctor detects it. Guided manual fix. |
| Antivirus flags the unsigned Windows binary | Medium (pre-GA) | Install blocked | Authenticode signing by GA. Documented workaround before that. |

## 12. Glossary
- **Add-on / item:** a registry entry: skill, agent, MCP server, mode, framework piece, template or app.
- **Loadout:** the add-ons active for a prompt or phase.
- **Scout:** the Haiku subagent that produces the intent plan.
- **Run / phase:** a multi-phase execution and one stage of it.
- **Gateway:** loadout's MCP server process, one per Claude Code session.
- **Active / dormant:** installed natively, versus kept in the library and linked in on demand.
- **`<claude>`:** the Claude Code config directory (`$CLAUDE_CONFIG_DIR`, or `~/.claude`).
- **`<home>`:** loadout's data directory (`$LOADOUT_HOME`, or the OS default; see ARCH §4.1).
