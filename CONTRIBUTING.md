# Contributing

## Setup
- [Bun](https://bun.sh) 1.4 (TypeScript runs directly; no build step for development).
- `bun install --frozen-lockfile`

## Checks (CI runs these on Linux, macOS and Windows)
```sh
bun run typecheck
bun test
```
Tests that start real Claude Code (`bun run spike ...`) cost money and need `CLAUDE_CODE_OAUTH_TOKEN` and `COST_CAP_USD`. CI does not run them on pushes.

## Rules
- Specs first: `docs/PRD.md` says what and why, `docs/ARCHITECTURE.md` says how. Change them with the code.
- Test first, and write the smallest change that does the job. No native addons.
- Hooks fail open: an error in loadout must never block a prompt.
- Use the helpers in `src/platform/` for files, links, locks and process starts, so all three systems keep working.
- Never log prompt text or secrets. Anything new that goes into the support bundle must be picked by name and redacted.
- One change per pull request; say what you checked and what you did not.
